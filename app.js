// PDF2MD Ultra v1.0.1 — interfaz y orquestación.
// El análisis vive en core.mjs (probado aparte). Aquí: PDF.js y
// Tesseract vendorizados, trabajos persistidos en IndexedDB página a
// página, OCR por regiones de imagen y exportación con manifiesto.
import { pageFromItems, pageFromOCR, errorPage, stripRepeated, toMarkdown, extractNumbers } from './core.mjs';

const $ = id => document.getElementById(id);
let cancelled = false, busy = false, outputs = [];
let pdfLib = null, ocrWorker = null, ocrLang = '';

// ---------- IndexedDB mínima para trabajos ----------
const idb = {
  db: null,
  open() {
    if (this.db) return Promise.resolve(this.db);
    return new Promise((ok, no) => {
      const r = indexedDB.open('pdf2md-ultra', 1);
      r.onupgradeneeded = () => r.result.createObjectStore('jobs', { keyPath: 'id' });
      r.onsuccess = () => { this.db = r.result; ok(this.db); };
      r.onerror = () => no(r.error);
    });
  },
  async put(job) {
    const db = await this.open();
    return new Promise((ok, no) => {
      const t = db.transaction('jobs', 'readwrite');
      t.objectStore('jobs').put(job);
      t.oncomplete = ok; t.onerror = () => no(t.error);
    });
  },
  async get(id) {
    const db = await this.open();
    return new Promise((ok, no) => {
      const r = db.transaction('jobs').objectStore('jobs').get(id);
      r.onsuccess = () => ok(r.result); r.onerror = () => no(r.error);
    });
  },
  async all() {
    const db = await this.open();
    return new Promise((ok, no) => {
      const r = db.transaction('jobs').objectStore('jobs').getAll();
      r.onsuccess = () => ok(r.result || []); r.onerror = () => no(r.error);
    });
  },
  async del(id) {
    const db = await this.open();
    return new Promise((ok, no) => {
      const t = db.transaction('jobs', 'readwrite');
      t.objectStore('jobs').delete(id);
      t.oncomplete = ok; t.onerror = () => no(t.error);
    });
  },
};

// ---------- Motores vendorizados ----------
async function engine() {
  if (!pdfLib) {
    pdfLib = await import('./vendor/pdfjs/pdf.mjs');
    pdfLib.GlobalWorkerOptions.workerSrc = './vendor/pdfjs/pdf.worker.mjs';
  }
  return pdfLib;
}

async function getOCR(lang) {
  if (ocrWorker && ocrLang === lang) return ocrWorker;
  if (ocrWorker) { try { await ocrWorker.terminate(); } catch { /* ya terminado */ } ocrWorker = null; }
  ocrWorker = await Tesseract.createWorker(lang, 1, {
    workerPath: './vendor/tesseract/worker.min.js',
    corePath: './vendor/tesseract',
    langPath: './vendor/data',
    cacheMethod: 'none', // los datos ya están en la caché de la app
  });
  ocrLang = lang;
  return ocrWorker;
}

// ---------- Geometría de imágenes para OCR regional ----------
function matMul(m1, m2) {
  const [a1, b1, c1, d1, e1, f1] = m1, [a2, b2, c2, d2, e2, f2] = m2;
  return [a1 * a2 + b1 * c2, a1 * b2 + b1 * d2, c1 * a2 + d1 * c2, c1 * b2 + d1 * d2,
          e1 * a2 + f1 * c2 + e2, e1 * b2 + f1 * d2 + f2];
}

// Regiones de imagen de la página, en píxeles del viewport dado.
// Devuelve [{x,y,w,h,area}] con area como fracción de la página.
async function imageRegions(page, viewport) {
  const lib = await engine();
  const OPS = lib.OPS;
  const opList = await page.getOperatorList();
  let ctm = [1, 0, 0, 1, 0, 0];
  const stack = [];
  const regions = [];
  const pageArea = viewport.width * viewport.height;
  for (let i = 0; i < opList.fnArray.length; i++) {
    const fn = opList.fnArray[i], args = opList.argsArray[i];
    if (fn === OPS.save) stack.push([...ctm]);
    else if (fn === OPS.restore) ctm = stack.pop() || [1, 0, 0, 1, 0, 0];
    else if (fn === OPS.transform) ctm = matMul(ctm, args);
    else if (fn === OPS.paintImageXObject || fn === OPS.paintInlineImageXObject || fn === OPS.paintJpegXObject) {
      const corners = [[0, 0], [1, 0], [0, 1], [1, 1]].map(([px, py]) => {
        const ux = ctm[0] * px + ctm[2] * py + ctm[4];
        const uy = ctm[1] * px + ctm[3] * py + ctm[5];
        return viewport.convertToViewportPoint(ux, uy);
      });
      const xs = corners.map(c => c[0]), ys = corners.map(c => c[1]);
      const x = Math.min(...xs), y = Math.min(...ys);
      const w = Math.max(...xs) - x, h = Math.max(...ys) - y;
      if (w > 20 && h > 10) regions.push({ x, y, w, h, area: (w * h) / pageArea });
    }
  }
  return regions;
}

async function renderCanvas(page, scaleWanted = 2.5) {
  const base = page.getViewport({ scale: 1 });
  const scale = Math.min(scaleWanted, 2200 / Math.max(base.width, base.height));
  const viewport = page.getViewport({ scale });
  const canvas = document.createElement('canvas');
  canvas.width = Math.ceil(viewport.width);
  canvas.height = Math.ceil(viewport.height);
  await page.render({ canvas, canvasContext: canvas.getContext('2d'), viewport }).promise;
  return { canvas, viewport };
}

// Texto de error útil aunque lo lanzado no sea un Error (v1.0.1:
// en Safari el OCR puede rechazar con objetos sin .message y el
// informe acababa diciendo solo «undefined»).
function errText(e) {
  if (e == null) return 'error desconocido (sin valor)';
  if (typeof e === 'string') return e;
  const parts = [];
  if (e.name) parts.push(e.name);
  if (e.message) parts.push(e.message);
  if (!parts.length) { try { parts.push(JSON.stringify(e)); } catch { parts.push(Object.prototype.toString.call(e)); } }
  return parts.join(': ');
}

// ---------- Conversión ----------
async function convertPage(page, n, mode, lang) {
  const viewport = page.getViewport({ scale: 1 });
  const size = { width: viewport.width, height: viewport.height };
  let tc;
  try { tc = await page.getTextContent(); }
  catch (e) { throw new Error('paso texto: ' + errText(e)); }
  const nativePage = pageFromItems(n, tc.items, size);
  const nativeChars = nativePage.blocks.map(b => b.text).join('').replace(/\s/g, '').length;

  if (mode === 'native') return nativePage;

  if (mode === 'ocr' || nativeChars < 40) {
    let canvas;
    try { ({ canvas } = await renderCanvas(page)); }
    catch (e) { throw new Error('paso render: ' + errText(e)); }
    try {
      let w;
      try { w = await getOCR(lang); }
      catch (e) { throw new Error('paso ocr-inicio: ' + errText(e)); }
      let r;
      try { r = await w.recognize(canvas); }
      catch (e) { throw new Error('paso ocr: ' + errText(e)); }
      const ocrPage = pageFromOCR(n, r.data.text, r.data.confidence, size);
      if (ocrPage.blocks.length) return ocrPage;
    } finally { canvas.width = canvas.height = 0; }
    return nativePage;
  }

  // Adaptativo con texto nativo: OCR solo en regiones de imagen grandes.
  const { canvas, viewport: vp } = await renderCanvas(page);
  try {
    const regions = (await imageRegions(page, vp)).filter(r => r.area > 0.04);
    if (!regions.length) return nativePage;
    const w = await getOCR(lang);
    for (const r of regions) {
      const res = await w.recognize(canvas, {
        rectangle: { left: Math.floor(r.x), top: Math.floor(r.y), width: Math.floor(r.w), height: Math.floor(r.h) },
      });
      const text = (res.data.text || '').trim();
      if (text.length >= 3) {
        nativePage.blocks.push({ type: 'paragraph', text: text.replace(/\s*\n\s*/g, ' '), bbox: null, source: 'ocr' });
        nativePage.warnings.push('Región de imagen con texto añadida por OCR.');
      }
    }
    return nativePage;
  } catch (e) {
    nativePage.warnings.push('OCR regional falló: ' + errText(e));
    return nativePage;
  } finally { canvas.width = canvas.height = 0; }
}

async function openDocument(lib, file, statusEl) {
  const data = await file.arrayBuffer();
  try {
    return await lib.getDocument({ data, isEvalSupported: false }).promise;
  } catch (e) {
    if (e && e.name === 'PasswordException') {
      const pw = prompt(`«${file.name}» está protegido. Escribe su contraseña:`);
      if (pw == null) throw new Error('PDF protegido: no se escribió contraseña.');
      return await lib.getDocument({ data, isEvalSupported: false, password: pw }).promise;
    }
    throw e;
  }
}

function show() {
  const r = outputs[Number($('results').value)];
  $('out').value = r?.md || '';
  $('audit').textContent = r ? r.audit.join('\n') : '';
}
$('results').onchange = show;
$('out').oninput = () => { const r = outputs[Number($('results').value)]; if (r) r.md = $('out').value; };
$('stop').onclick = () => { cancelled = true; $('status').textContent = 'Cancelación solicitada; esperando la página actual…'; };

async function refreshJobs() {
  const jobs = await idb.all().catch(() => []);
  $('jobs').replaceChildren(...jobs.map(j => new Option(`${j.name} — ${j.pages.length}/${j.totalPages} páginas`, j.id)));
  if (navigator.storage?.estimate) {
    const est = await navigator.storage.estimate();
    $('storage').innerHTML = `<small>Almacenamiento de la app: ${((est.usage || 0) / 1048576).toFixed(1)} MB usados de ${((est.quota || 0) / 1073741824).toFixed(1)} GB asignados.</small>`;
  }
}

$('loadjob').onclick = async () => {
  const job = await idb.get($('jobs').value);
  if (!job) return;
  const doc = { pages: job.pages, repeatedRemoved: job.repeatedRemoved || 0 };
  const md = toMarkdown(doc, job.name.replace(/\.pdf$/i, ''));
  outputs = [{ name: job.name.replace(/\.pdf$/i, '') + '.md', md, audit: job.pages.flatMap(p => p.warnings.map(w => `Página ${p.number}: ${w}`)), job }];
  $('results').replaceChildren(new Option(outputs[0].name, 0));
  show();
};
$('deljob').onclick = async () => { await idb.del($('jobs').value); await refreshJobs(); };

$('run').onclick = async () => {
  if (busy) return;
  const files = [...$('files').files];
  if (!files.length) { $('status').textContent = 'Elige al menos un PDF.'; return; }
  busy = true; cancelled = false; outputs = []; $('results').replaceChildren(); show();
  try {
    const lib = await engine();
    const totalPagesAll = files.length; // el progreso fino es por archivo
    for (let fi = 0; fi < files.length; fi++) {
      const f = files[fi];
      if (cancelled) break;
      let doc = null;
      const job = {
        id: 'job-' + Date.now() + '-' + fi, name: f.name,
        created: new Date().toISOString(), pages: [], totalPages: 0, repeatedRemoved: 0,
      };
      try {
        doc = await openDocument(lib, f);
        job.totalPages = doc.numPages;
        for (let n = 1; n <= doc.numPages && !cancelled; n++) {
          $('status').textContent = `${f.name}: página ${n}/${doc.numPages}`;
          const page = await doc.getPage(n);
          try { job.pages.push(await convertPage(page, n, $('mode').value, $('lang').value)); }
          catch (e) { job.pages.push(errorPage(n, errText(e))); }
          finally { page.cleanup(); }
          await idb.put(job); // el trabajo sobrevive a un cierre
          $('progress').value = (fi + n / doc.numPages) / totalPagesAll;
        }
      } catch (e) {
        job.pages.push(errorPage(1, errText(e)));
      } finally { if (doc) await doc.destroy(); }
      const ir = { pages: job.pages, repeatedRemoved: 0 };
      ir.repeatedRemoved = stripRepeated(ir);
      job.repeatedRemoved = ir.repeatedRemoved;
      await idb.put(job);
      const md = toMarkdown(ir, f.name.replace(/\.pdf$/i, ''));
      const nums = extractNumbers(ir);
      const audit = [
        `Cifras detectadas con posición: ${nums.length}`,
        ...job.pages.flatMap(p => p.warnings.map(w => `Página ${p.number}: ${w}`)),
      ];
      outputs.push({ name: f.name.replace(/\.pdf$/i, '') + (cancelled ? '.parcial' : '') + '.md', md, audit, job });
      $('results').add(new Option(outputs[outputs.length - 1].name, outputs.length - 1));
      $('results').value = outputs.length - 1;
      show();
    }
    $('status').textContent = cancelled ? 'Cancelado; lo convertido quedó guardado.' : 'Finalizado; revisa las advertencias.';
    if (!cancelled && navigator.storage?.persist) await navigator.storage.persist();
    await refreshJobs();
  } catch (e) {
    $('status').textContent = 'Error: ' + errText(e);
  } finally {
    busy = false;
    if (ocrWorker) { try { await ocrWorker.terminate(); } catch { /* noop */ } ocrWorker = null; }
  }
};

// ---------- Exportación ----------
function download(name, blob) {
  const u = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = u; a.download = name;
  document.body.append(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(u), 30000);
}
$('save').onclick = () => {
  const r = outputs[Number($('results').value)];
  if (r) download(r.name, new Blob([r.md], { type: 'text/markdown;charset=utf-8' }));
};

// ZIP mínimo (sin compresión) para MD + informe JSON, sin dependencias.
function zipStore(files) {
  const enc = new TextEncoder();
  const chunks = [], central = [];
  let offset = 0;
  const crcTable = zipStore.table || (zipStore.table = (() => {
    const t = [];
    for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xEDB88320 ^ (c >>> 1) : c >>> 1; t[n] = c >>> 0; }
    return t;
  })());
  const crc32 = bytes => { let c = 0xFFFFFFFF; for (const b of bytes) c = crcTable[(c ^ b) & 0xFF] ^ (c >>> 8); return (c ^ 0xFFFFFFFF) >>> 0; };
  for (const f of files) {
    const name = enc.encode(f.name), data = enc.encode(f.data), crc = crc32(data);
    // OJO: DataView escribe en big-endian si no se pasa `true`; el ZIP
    // exige little-endian (v1.0.0 salió con los campos invertidos y el
    // ZIP no abría: bug cazado en la primera prueba real, 1 dic 2026).
    const head = new DataView(new ArrayBuffer(30));
    head.setUint32(0, 0x04034b50, true); head.setUint16(4, 20, true); head.setUint32(14, crc, true);
    head.setUint32(18, data.length, true); head.setUint32(22, data.length, true); head.setUint16(26, name.length, true);
    chunks.push(new Uint8Array(head.buffer), name, data);
    const cen = new DataView(new ArrayBuffer(46));
    cen.setUint32(0, 0x02014b50, true); cen.setUint16(4, 20, true); cen.setUint16(6, 20, true);
    cen.setUint32(16, crc, true); cen.setUint32(20, data.length, true); cen.setUint32(24, data.length, true);
    cen.setUint16(28, name.length, true); cen.setUint32(42, offset, true);
    central.push(new Uint8Array(cen.buffer), name);
    offset += 30 + name.length + data.length;
  }
  const cenSize = central.reduce((s, c) => s + c.length, 0);
  const end = new DataView(new ArrayBuffer(22));
  end.setUint32(0, 0x06054b50, true); end.setUint16(8, files.length, true); end.setUint16(10, files.length, true);
  end.setUint32(12, cenSize, true); end.setUint32(16, offset, true);
  return new Blob([...chunks, ...central, new Uint8Array(end.buffer)], { type: 'application/zip' });
}
$('savezip').onclick = () => {
  const r = outputs[Number($('results').value)];
  if (!r || !r.job) return;
  const informe = JSON.stringify({ job: r.job.name, pages: r.job.pages, numbers: extractNumbers({ pages: r.job.pages }) }, null, 2);
  download(r.name.replace(/\.md$/, '') + '.zip', zipStore([
    { name: r.name, data: r.md },
    { name: 'informe.json', data: informe },
  ]));
};
$('copy').onclick = async () => {
  try { await navigator.clipboard.writeText($('out').value); $('status').textContent = 'Copiado'; }
  catch { $('out').select(); $('status').textContent = 'Selecciona Copiar en el menú del dispositivo'; }
};

if ('serviceWorker' in navigator) navigator.serviceWorker.register('./sw.js').catch(() => {});
refreshJobs();

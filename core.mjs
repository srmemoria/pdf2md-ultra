// PDF2MD Ultra — núcleo de análisis y exportación (v1, 1 dic 2026)
// Sin dependencias. Funciona igual en navegador y en Node: recibe los
// fragmentos de texto de PDF.js y produce una representación intermedia
// (IR) por bloques, y de ahí el Markdown. No promete tablas ni fórmulas:
// lo que no sabe resolver lo deja como párrafo y lo anota en warnings.

export function fragmentHeight(t) {
  const [, , c, d] = t.transform;
  const s = Math.hypot(c, d);
  // En matrices degeneradas (p. ej. [1,0,0,1]) manda la altura de PDF.js.
  return s >= 2 ? s : (t.height || s || 10);
}

// Fragmentos PDF.js -> líneas con geometría.
export function groupLines(items) {
  const frags = [];
  for (const t of items) {
    if (!t.str || !t.str.trim()) continue;
    frags.push({ s: t.str, x: t.transform[4], y: t.transform[5], w: t.width || 0, h: fragmentHeight(t) });
  }
  frags.sort((a, b) => (b.y - a.y) || (a.x - b.x));
  const lines = [];
  for (const f of frags) {
    // Una línea exige misma base Y y continuidad en X: un fragmento
    // separado por una canaleta (>36 pt) es otra línea (otra columna),
    // aunque comparta la Y. Sin esto, las columnas se entrelazan.
    const line = lines.find(l => {
      if (Math.abs(l.y - f.y) > Math.max(1.5, 0.35 * Math.min(l.h, f.h))) return false;
      const lx0 = Math.min(...l.items.map(i => i.x));
      const lx1 = Math.max(...l.items.map(i => i.x + i.w));
      const gap = Math.max(lx0 - (f.x + f.w), f.x - lx1);
      return gap <= Math.max(36, 3 * f.h);
    });
    if (line) { line.items.push(f); line.h = Math.max(line.h, f.h); }
    else lines.push({ y: f.y, h: f.h, items: [f] });
  }
  for (const l of lines) {
    l.items.sort((a, b) => a.x - b.x);
    l.x0 = Math.min(...l.items.map(i => i.x));
    l.x1 = Math.max(...l.items.map(i => i.x + i.w));
    l.text = joinFragments(l.items);
    l.h = Math.max(...l.items.map(i => i.h));
  }
  lines.sort((a, b) => b.y - a.y);
  return lines;
}

// Une fragmentos de una línea sin inventar espacios: solo añade espacio
// si el hueco geométrico lo justifica (>25% de la altura de fuente).
export function joinFragments(items) {
  let out = '';
  for (let i = 0; i < items.length; i++) {
    const it = items[i];
    if (i > 0) {
      const prev = items[i - 1];
      const gap = it.x - (prev.x + prev.w);
      const needsSpace = gap > 0.25 * prev.h && !out.endsWith(' ') && !it.s.startsWith(' ');
      if (needsSpace) out += ' ';
    }
    out += it.s;
  }
  return out.replace(/\s+/g, ' ').trim();
}

// Detecta una canaleta vertical (gutter) que separa dos columnas.
// Devuelve {gutter:[gx0,gx1]} o null. Tolera hasta 15% de líneas que
// cruzan (títulos a ancho completo).
export function detectColumns(lines) {
  if (lines.length < 6) return null;
  const edges = new Set();
  for (const l of lines) { edges.add(Math.round(l.x0)); edges.add(Math.round(l.x1)); }
  const sorted = [...edges].sort((a, b) => a - b);
  let best = null;
  for (let i = 0; i < sorted.length; i++) {
    for (let j = i + 1; j < sorted.length; j++) {
      const gx0 = sorted[i], gx1 = sorted[j];
      if (gx1 - gx0 < 18) continue;
      let left = 0, right = 0, cross = 0;
      for (const l of lines) {
        if (l.x1 <= gx0) left++;
        else if (l.x0 >= gx1) right++;
        else cross++; // cruza la canaleta o invade su interior: la banda no es hueco limpio
      }
      if (left >= 3 && right >= 3 && cross <= Math.max(1, lines.length * 0.15)) {
        if (!best || (gx1 - gx0) > (best.gutter[1] - best.gutter[0])) best = { gutter: [gx0, gx1] };
      }
    }
  }
  return best;
}

// Ordena las líneas en orden de lectura. Sin columnas: de arriba abajo.
// Con columnas: segmentos separados por líneas que cruzan la canaleta;
// dentro de cada segmento, primero la columna izquierda entera y luego
// la derecha.
export function readingOrder(lines) {
  const cols = detectColumns(lines);
  if (!cols) return { lines: [...lines].sort((a, b) => b.y - a.y), columns: 1 };
  const [gx0, gx1] = cols.gutter;
  const side = l => {
    if (l.x1 <= gx0) return 'L';
    if (l.x0 >= gx1) return 'R';
    if (l.x0 < gx0 && l.x1 > gx1) return 'S'; // cruza la canaleta entera: título a ancho completo
    return (l.x0 + (l.x1 - l.x0) / 2 < (gx0 + gx1) / 2) ? 'L' : 'R';
  };
  // ¿Columnas de texto o filas de tabla? Si la mayoría de las líneas de
  // un lado tiene pareja a la misma altura en el otro, es una tabla:
  // el orden correcto es por filas, no por columnas.
  const Ls = lines.filter(l => side(l) === 'L');
  const Rs = lines.filter(l => side(l) === 'R');
  if (Ls.length >= 2 && Rs.length >= 2) {
    const paired = Ls.filter(l => Rs.some(r => Math.abs(r.y - l.y) <= Math.max(2, 0.4 * l.h))).length;
    // Pareja a la misma altura no basta: en prosa a dos columnas las
    // líneas también pueden ir sincronizadas. La señal de tabla es que
    // el lado derecho son celdas cortas (importes, fechas), no frases.
    const medL = median(Ls.map(l => l.text.length));
    const medR = median(Rs.map(l => l.text.length));
    if (paired / Ls.length >= 0.6 && medR < medL * 0.55) {
      const rowsSorted = [...lines].sort((a, b) => (b.y - a.y) || (a.x0 - b.x0));
      rowsSorted.forEach((l, i) => { l.col = i; });
      return { lines: rowsSorted, columns: 1, mode: 'rows' };
    }
  }
  const sorted = [...lines].sort((a, b) => b.y - a.y);
  const out = [];
  let segment = [];
  let group = 0; // identificador de columna/segmento: buildBlocks corta el párrafo al cambiar
  const flush = () => {
    const L = segment.filter(l => side(l) === 'L');
    const R = segment.filter(l => side(l) === 'R');
    L.forEach(l => { l.col = group; });
    R.forEach(l => { l.col = group + 1; });
    out.push(...L, ...R);
    group += 2;
    segment = [];
  };
  for (const l of sorted) {
    if (side(l) === 'S') { flush(); l.col = group++; out.push(l); }
    else segment.push(l);
  }
  flush();
  return { lines: out, columns: 2 };
}

const LIST_RE = /^\s*(?:[•·▪◦–-]\s+|\d{1,3}[.)]\s+|[a-zA-Z][.)]\s+)/;

export function median(nums) {
  if (!nums.length) return 10;
  const s = [...nums].sort((a, b) => a - b);
  return s[Math.floor(s.length / 2)];
}

// Líneas ordenadas -> bloques tipados.
export function buildBlocks(orderedLines) {
  if (!orderedLines.length) return [];
  const med = median(orderedLines.map(l => l.h));
  const blocks = [];
  let para = [];
  const flushPara = () => {
    if (para.length) { blocks.push(makeParagraph(para)); para = []; }
  };
  let prev = null;
  for (const l of orderedLines) {
    const gap = prev ? (prev.y - l.y) : 0;
    if (l.h >= med * 1.55 && l.text.length < 140) {
      flushPara(); blocks.push({ type: 'heading2', lines: [l] }); prev = l; continue;
    }
    if (l.h >= med * 1.28 && l.text.length < 120 && (gap > med * 1.9 || !prev)) {
      flushPara(); blocks.push({ type: 'heading3', lines: [l] }); prev = l; continue;
    }
    if (LIST_RE.test(l.text)) {
      flushPara(); blocks.push({ type: 'list', lines: [l] }); prev = l; continue;
    }
    if (prev && para.length && gap > med * 2.1) flushPara();
    if (prev && para.length && l.col !== undefined && prev.col !== undefined && l.col !== prev.col) flushPara();
    para.push(l); prev = l;
  }
  flushPara();
  return blocks.map(b => ({
    type: b.type,
    text: b.type === 'list' ? b.lines[0].text.replace(LIST_RE, '').trim() : joinLines(b.lines),
    bbox: [Math.min(...b.lines.map(l => l.x0)), Math.min(...b.lines.map(l => l.y)),
           Math.max(...b.lines.map(l => l.x1)), Math.max(...b.lines.map(l => l.y + l.h))],
    source: 'native',
  }));
}

// Une las líneas de un párrafo: espacio normal, y reparación de palabra
// partida con guion al final de línea (infor- / mación -> información).
export function joinLines(lines) {
  let out = '';
  for (let i = 0; i < lines.length; i++) {
    const t = lines[i].text;
    if (i === 0) { out = t; continue; }
    if (/[A-Za-zÁÉÍÓÚÜÑáéíóúüñ]-$/.test(out) && /^[a-záéíóúüñ]/.test(t)) out = out.slice(0, -1) + t;
    else out += ' ' + t;
  }
  return out.trim();
}

function makeParagraph(lines) { return { type: 'paragraph', lines }; }

// Página: items de PDF.js -> página IR.
export function pageFromItems(number, items, pageSize = { width: 612, height: 792 }) {
  const lines = groupLines(items);
  const { lines: ordered, columns, mode } = readingOrder(lines);
  const blocks = buildBlocks(ordered);
  const warnings = [];
  if (columns === 2) warnings.push('Página con 2 columnas detectadas; orden de lectura por columnas.');
  if (mode === 'rows') warnings.push('Filas alineadas a dos lados: tratado como tabla, orden por filas. La salida no es una tabla Markdown.');
  if (!blocks.length) warnings.push('Sin texto nativo recuperado.');
  return { number, width: pageSize.width, height: pageSize.height, blocks, warnings, status: blocks.length ? 'ok' : 'empty' };
}

// Página construida desde texto OCR (una región o la página entera).
export function pageFromOCR(number, text, confidence, pageSize = { width: 612, height: 792 }) {
  const paras = text.split(/\n\s*\n/).map(s => s.trim()).filter(Boolean);
  const blocks = paras.map(p => ({ type: 'paragraph', text: p.replace(/\s*\n\s*/g, ' '), bbox: null, source: 'ocr' }));
  return {
    number, width: pageSize.width, height: pageSize.height, blocks,
    warnings: [`Texto por OCR (confianza estimada ${Math.round(confidence || 0)}%).`],
    status: blocks.length ? 'ocr' : 'empty',
  };
}

export function errorPage(number, message) {
  return { number, width: 0, height: 0, blocks: [], warnings: [`Error: ${message}`], status: 'error', error: String(message) };
}

// Detección de cabeceras/pies repetidos en todo el documento: líneas con
// el mismo texto en la franja superior o inferior de >=50% de las
// páginas se retiran del cuerpo y se cuentan en el manifiesto.
export function stripRepeated(doc) {
  const counts = new Map();
  const total = doc.pages.filter(p => p.blocks.length).length;
  if (total < 2) return 0;
  // En documentos de 2 páginas se exige repetición total; en los demás, >=50%.
  const need = total === 2 ? 2 : Math.ceil(total * 0.5);
  for (const p of doc.pages) {
    const seen = new Set();
    for (const b of p.blocks) {
      if (!b.bbox) continue;
      const zone = b.bbox[3] > p.height * 0.92 ? 'top' : b.bbox[1] < p.height * 0.08 ? 'bottom' : null;
      if (!zone) continue;
      const key = zone + '|' + b.text.trim().toLowerCase();
      if (!seen.has(key)) { counts.set(key, (counts.get(key) || 0) + 1); seen.add(key); }
    }
  }
  let removed = 0;
  for (const p of doc.pages) {
    p.blocks = p.blocks.filter(b => {
      if (!b.bbox) return true;
      const zone = b.bbox[3] > p.height * 0.92 ? 'top' : b.bbox[1] < p.height * 0.08 ? 'bottom' : null;
      if (!zone) return true;
      const key = zone + '|' + b.text.trim().toLowerCase();
      if ((counts.get(key) || 0) >= need) { removed++; return false; }
      return true;
    });
  }
  return removed;
}

// Escapa el marcado que el texto del documento no debe inyectar en la
// salida. Solo se escapa el texto del documento; el marcado propio de
// la app (encabezados, listas) se genera fuera de esta función.
export function escapeMarkdown(text) {
  return text
    .replace(/\\/g, '\\\\')
    .replace(/`/g, '\\`')
    .replace(/\|/g, '\\|')
    .replace(/<!--/g, '<\\!--')
    .replace(/^(\s{0,3})(#{1,6}\s)/, '$1\\$2')
    .replace(/^(\s*)>/, '$1\\>');
}

// Documento IR -> Markdown con manifiesto de cobertura. Ninguna página
// desaparece: las fallidas y las vacías quedan marcadas en el archivo.
export function toMarkdown(doc, title = 'Documento') {
  const pages = doc.pages;
  const failed = pages.filter(p => p.status === 'error');
  const ocr = pages.filter(p => p.status === 'ocr');
  const empty = pages.filter(p => p.status === 'empty');
  const out = [];
  out.push(`<!-- PDF2MD Ultra
título: ${title}
páginas: ${pages.length}
con texto: ${pages.length - failed.length - empty.length}
con OCR: ${ocr.length ? ocr.map(p => p.number).join(', ') : 'ninguna'}
vacías: ${empty.length ? empty.map(p => p.number).join(', ') : 'ninguna'}
con error: ${failed.length ? failed.map(p => p.number).join(', ') : 'ninguna'}
cabeceras/pies repetidos retirados: ${doc.repeatedRemoved || 0}
-->`);
  for (const p of pages) {
    out.push(`<!-- página ${p.number} -->`);
    if (p.status === 'error') { out.push(`<!-- ERROR en página ${p.number}: ${p.error} -->`); continue; }
    if (!p.blocks.length) { out.push(`<!-- página ${p.number} sin texto recuperado -->`); continue; }
    for (const b of p.blocks) {
      if (b.type === 'heading2') out.push('## ' + escapeMarkdown(b.text));
      else if (b.type === 'heading3') out.push('### ' + escapeMarkdown(b.text));
      else if (b.type === 'list') out.push('- ' + escapeMarkdown(b.text));
      else out.push(escapeMarkdown(b.text));
    }
  }
  return out.join('\n\n') + '\n';
}

// Normaliza un token numérico a forma canónica comparable:
// '1,234.56' (EN) y '1.234,56' (ES) -> '1234.56'; '-3.5%' -> '-3.5%'.
export function normalizeNumber(raw) {
  let s = raw.trim();
  const pct = s.endsWith('%') ? '%' : '';
  s = s.replace('%', '');
  const sign = s.startsWith('-') || s.startsWith('+') ? s[0] : '';
  s = s.replace(/^[+-]/, '');
  if (s.includes(',') && s.includes('.')) {
    if (s.lastIndexOf(',') > s.lastIndexOf('.')) s = s.replace(/\./g, '').replace(',', '.');
    else s = s.replace(/,/g, '');
  } else if (s.includes(',')) {
    const parts = s.split(',');
    if (parts.length > 1 && parts.every((p, i) => i === 0 || p.length === 3)) s = parts.join('');
    else s = s.replace(',', '.');
  }
  return sign + s + pct;
}

const NUM_RE = /(?<!\w)[+-]?\d+(?:[.,]\d+)*%?/g;

// Cifras con posición: página y bloque. Base del validador y del
// evaluador corregido (la métrica ciega a la posición fue el hallazgo
// C4 de la auditoría del 1 dic 2026).
export function extractNumbers(doc) {
  const out = [];
  for (const p of doc.pages) {
    p.blocks.forEach((b, bi) => {
      const found = b.text.match(NUM_RE) || [];
      found.forEach((raw, ti) => out.push({ raw, value: normalizeNumber(raw), page: p.number, block: bi, index: ti }));
    });
  }
  return out;
}

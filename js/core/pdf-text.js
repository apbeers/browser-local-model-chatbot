// Best-effort text from a PDF, with no library: reads the objects (including
// compressed object streams), inflates content streams with the browser's
// DecompressionStream, maps character codes through each font's ToUnicode table,
// and collects the text drawn by Tj, TJ, ' and ". Works for most PDFs exported
// from word processors and browsers. Scanned PDFs (pictures of text) have no
// text to read, and some unusual encodings come out garbled: the caller checks.

const latin1 = (bytes) => {
  let s = "";
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  return s;
};
const toBytes = (str) => {
  const b = new Uint8Array(str.length);
  for (let i = 0; i < str.length; i++) b[i] = str.charCodeAt(i) & 0xff;
  return b;
};

async function inflate(bytes) {
  for (const format of ["deflate", "deflate-raw"]) {
    try {
      const ds = new DecompressionStream(format);
      const out = new Response(new Blob([bytes]).stream().pipeThrough(ds));
      return new Uint8Array(await out.arrayBuffer());
    } catch {
      /* try the next format */
    }
  }
  return null;
}

// Object number -> {dict, stream (raw string or null)}
async function readObjects(src) {
  const objs = new Map();
  const re = /(\d+)\s+(\d+)\s+obj\b/g;
  let m;
  while ((m = re.exec(src))) {
    const start = m.index + m[0].length;
    const end = src.indexOf("endobj", start);
    if (end < 0) break;
    const body = src.slice(start, end);
    const si = body.search(/\bstream\r?\n/);
    let dict = body;
    let stream = null;
    if (si >= 0) {
      dict = body.slice(0, si);
      const dataStart = body.indexOf("\n", si) + 1;
      let dataEnd = body.lastIndexOf("endstream");
      if (dataEnd < 0) dataEnd = body.length;
      stream = body.slice(dataStart, dataEnd).replace(/\r?\n$/, "");
    }
    objs.set(+m[1], { dict, stream });
    re.lastIndex = end;
  }
  // Objects packed in compressed object streams (PDF 1.5+).
  for (const [, o] of [...objs]) {
    if (!/\/Type\s*\/ObjStm/.test(o.dict) || o.stream == null) continue;
    const data = await streamData(o);
    if (!data) continue;
    const n = +(o.dict.match(/\/N\s+(\d+)/) || [])[1] || 0;
    const first = +(o.dict.match(/\/First\s+(\d+)/) || [])[1] || 0;
    const head = data.slice(0, first).trim().split(/\s+/).map(Number);
    for (let i = 0; i < n; i++) {
      const num = head[i * 2];
      const off = first + head[i * 2 + 1];
      const next = i + 1 < n ? first + head[(i + 1) * 2 + 1] : data.length;
      if (!objs.has(num)) objs.set(num, { dict: data.slice(off, next), stream: null });
    }
  }
  return objs;
}

const cache = new WeakMap();
async function streamData(o) {
  if (cache.has(o)) return cache.get(o);
  let out = null;
  if (o.stream != null) {
    const filters = (o.dict.match(/\/Filter\s*(\[[^\]]*\]|\/\w+)/) || [])[1] || "";
    if (!filters) out = o.stream;
    else if (/^\/FlateDecode$|^\[\s*\/FlateDecode\s*\]$/.test(filters.trim())) {
      const b = await inflate(toBytes(o.stream));
      out = b ? latin1(b) : null;
    }
    // Other filters (images, LZW, ...) carry no text we can read.
  }
  cache.set(o, out);
  return out;
}

const ref = (s, key) => {
  const m = s.match(new RegExp("\\/" + key + "\\s+(\\d+)\\s+\\d+\\s+R"));
  return m ? +m[1] : null;
};

// ToUnicode CMap -> Map(code -> string), plus the code length in bytes.
function parseCMap(text) {
  const map = new Map();
  let bytes = 1;
  const hexStr = (h) => {
    let s = "";
    for (let i = 0; i + 3 < h.length + 1; i += 4) s += String.fromCharCode(parseInt(h.slice(i, i + 4), 16));
    return s;
  };
  const range = text.match(/begincodespacerange\s*<([0-9a-fA-F]+)>/);
  if (range) bytes = range[1].length / 2;
  for (const block of text.match(/beginbfchar[\s\S]*?endbfchar/g) || []) {
    for (const m of block.matchAll(/<([0-9a-fA-F]+)>\s*<([0-9a-fA-F]+)>/g)) map.set(parseInt(m[1], 16), hexStr(m[2]));
  }
  for (const block of text.match(/beginbfrange[\s\S]*?endbfrange/g) || []) {
    for (const m of block.matchAll(/<([0-9a-fA-F]+)>\s*<([0-9a-fA-F]+)>\s*(<([0-9a-fA-F]+)>|\[([^\]]*)\])/g)) {
      const lo = parseInt(m[1], 16);
      const hi = parseInt(m[2], 16);
      if (hi - lo > 65535) continue;
      if (m[4]) {
        const base = parseInt(m[4], 16);
        for (let c = lo; c <= hi; c++) map.set(c, String.fromCharCode(base + (c - lo)));
      } else {
        const list = [...m[5].matchAll(/<([0-9a-fA-F]+)>/g)].map((x) => hexStr(x[1]));
        list.forEach((s, i) => map.set(lo + i, s));
      }
    }
  }
  return { map, bytes };
}

// PDF string literal "(...)" body -> bytes as a latin1 string.
function unescapeLiteral(s) {
  return s.replace(/\\(\d{1,3}|.|\n)/g, (_, c) => {
    if (/^\d/.test(c)) return String.fromCharCode(parseInt(c, 8) & 0xff);
    return { n: "\n", r: "\r", t: "\t", b: "\b", f: "\f", "\n": "" }[c] ?? c;
  });
}

function decode(raw, font) {
  if (!font) return raw.replace(/[^\x20-\x7e -ÿ\n]/g, "");
  let out = "";
  for (let i = 0; i < raw.length; i += font.bytes) {
    let code = 0;
    for (let k = 0; k < font.bytes; k++) code = (code << 8) | (raw.charCodeAt(i + k) || 0);
    const s = font.map.get(code);
    out += s != null ? s : font.bytes === 1 ? String.fromCharCode(code) : "";
  }
  return out;
}

// Text drawn by one content stream.
function contentText(src, fonts) {
  let out = "";
  let font = null;
  const tokens = /\/([^\s/<>[\]()]+)\s+[-\d.]+\s+Tf|\((?:\\[\s\S]|[^\\)])*\)|<[0-9a-fA-F\s]*>|\[|\]|T\*|Td|TD|Tm|ET|Tj|TJ|'|"/g;
  let m;
  let pending = "";
  let inArray = false;
  while ((m = tokens.exec(src))) {
    const t = m[0];
    if (m[1]) font = fonts.get(m[1]) || null;
    else if (t[0] === "(") pending += decode(unescapeLiteral(t.slice(1, -1)), font);
    else if (t[0] === "<") {
      const hex = t.slice(1, -1).replace(/\s/g, "");
      let raw = "";
      for (let i = 0; i < hex.length; i += 2) raw += String.fromCharCode(parseInt(hex.slice(i, i + 2).padEnd(2, "0"), 16));
      pending += decode(raw, font);
    } else if (t === "[") inArray = true;
    else if (t === "]") inArray = false;
    else if (t === "Tj" || t === "TJ") {
      out += pending;
      pending = "";
    } else if (t === "'" || t === '"') {
      out += "\n" + pending;
      pending = "";
    } else if (t === "T*" || t === "Td" || t === "TD") {
      if (!inArray && out && !out.endsWith("\n")) out += "\n";
    } else if (t === "ET") {
      if (out && !out.endsWith("\n")) out += "\n";
    }
  }
  return out;
}

/** Text of a PDF (ArrayBuffer or Uint8Array). Throws if it isn't a PDF. */
export async function pdfText(buffer) {
  const bytes = buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer);
  const src = latin1(bytes);
  if (!src.startsWith("%PDF")) throw new Error("Not a PDF file.");
  if (/\/Encrypt\s+\d+\s+\d+\s+R/.test(src)) throw new Error("This PDF is encrypted, so its text can't be read.");
  const objs = await readObjects(src);
  // Font resource names (/F1 ...) -> their ToUnicode tables. Names are merged
  // across pages; they're usually the same font, and this keeps it simple.
  const fontCMaps = new Map();
  const fonts = new Map();
  for (const [, o] of objs) {
    const fontDict = o.dict.match(/\/Font\s*<<([\s\S]*?)>>/);
    let entries = fontDict ? fontDict[1] : null;
    if (!entries) {
      const fr = ref(o.dict, "Font");
      const fo = fr != null && objs.get(fr);
      if (fo) entries = fo.dict;
    }
    if (!entries) continue;
    for (const m of entries.matchAll(/\/([^\s/<>[\]()]+)\s+(\d+)\s+\d+\s+R/g)) {
      if (fonts.has(m[1])) continue;
      const fobj = objs.get(+m[2]);
      if (!fobj) continue;
      const tu = ref(fobj.dict, "ToUnicode");
      if (tu == null) {
        fonts.set(m[1], null);
        continue;
      }
      if (!fontCMaps.has(tu)) {
        const data = objs.get(tu) && (await streamData(objs.get(tu)));
        fontCMaps.set(tu, data ? parseCMap(data) : null);
      }
      fonts.set(m[1], fontCMaps.get(tu));
    }
  }
  // Pages in reading order: walk the page tree from its root (/Type /Pages
  // without /Parent); fall back to object order if that fails.
  const isPage = (o) => o && /\/Type\s*\/Page\b/.test(o.dict);
  const order = [];
  const seen = new Set();
  const walkTree = (id) => {
    const o = objs.get(id);
    if (!o || seen.has(id)) return;
    seen.add(id);
    if (isPage(o)) return order.push(o);
    const kids = o.dict.match(/\/Kids\s*\[([^\]]*)\]/);
    if (kids) for (const m of kids[1].matchAll(/(\d+)\s+\d+\s+R/g)) walkTree(+m[1]);
  };
  for (const [id, o] of objs) if (/\/Type\s*\/Pages\b/.test(o.dict) && !/\/Parent\s/.test(o.dict)) walkTree(id);
  const pages = order.length ? order : [...objs.values()].filter(isPage);
  const pageTexts = [];
  for (const o of pages) {
    const ids = [];
    const arr = o.dict.match(/\/Contents\s*\[([^\]]*)\]/);
    if (arr) for (const m of arr[1].matchAll(/(\d+)\s+\d+\s+R/g)) ids.push(+m[1]);
    else {
      const one = ref(o.dict, "Contents");
      if (one != null) ids.push(one);
    }
    let text = "";
    for (const id of ids) {
      const c = objs.get(id);
      const data = c && (await streamData(c));
      if (data) text += contentText(data, fonts);
    }
    pageTexts.push(text.trim());
  }
  return pageTexts.filter(Boolean).join("\n\n").replace(/[ \t]+\n/g, "\n").replace(/\n{3,}/g, "\n\n");
}

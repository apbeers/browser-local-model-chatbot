// Back up everything you made to one file, and restore it on another device.
//
// The file (.llmbackup) is gzip-compressed JSON:
//   {format: "local-llm-bench-backup", version: 1, createdAt, app, device,
//    files: [{path, size, enc: "text"|"base64", data}], prefs: {key: value}}
// It holds every OPFS file the app keeps (chats, chat images and documents,
// projects, stats, Studio apps and their data, custom UIs, themes, settings,
// notes, logs) except downloaded models, which download again when used, plus
// a few per-browser preferences. Restoring adds and overwrites files; it never
// deletes anything that isn't in the backup.

import { getDir } from "./opfs.js";

export const FORMAT = "local-llm-bench-backup";
const SKIP = new Set(["tvmjs-opfs-store"]); // models: re-downloaded on use
// Per-browser preferences worth carrying over (not device-specific ones like the GPU limit).
const PREFS = ["model", "showStats", "showMsgStats", "theme", "themeMode", "dictationOk"];

const isText = (path) => /\.(json|md|txt|html|css|js|csv)$/i.test(path);

async function* walk(dir, prefix) {
  for await (const [name, handle] of dir.entries()) {
    const path = prefix ? `${prefix}/${name}` : name;
    if (!prefix && SKIP.has(name)) continue;
    if (handle.kind === "directory") yield* walk(handle, path);
    else yield { path, file: await handle.getFile() };
  }
}

function b64(buf) {
  const bytes = new Uint8Array(buf);
  let s = "";
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  return btoa(s);
}
function unb64(s) {
  const bin = atob(s);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

async function gzip(text) {
  if (typeof CompressionStream === "undefined") return new Blob([text], { type: "application/json" });
  return new Response(new Blob([text]).stream().pipeThrough(new CompressionStream("gzip"))).blob();
}
async function gunzip(blob) {
  const head = new Uint8Array(await blob.slice(0, 2).arrayBuffer());
  if (head[0] !== 0x1f || head[1] !== 0x8b) return blob.text(); // plain JSON
  return new Response(blob.stream().pipeThrough(new DecompressionStream("gzip"))).text();
}

/**
 * Builds the backup. onProgress({files, bytes}). Resolves to
 * {blob, name, files, bytes} (bytes before compression).
 */
export async function create({ appVersion = "", deviceName = "", onProgress } = {}) {
  const root = await navigator.storage.getDirectory();
  const files = [];
  let bytes = 0;
  for await (const { path, file } of walk(root, "")) {
    const text = isText(path);
    files.push({ path, size: file.size, enc: text ? "text" : "base64", data: text ? await file.text() : b64(await file.arrayBuffer()) });
    bytes += file.size;
    if (onProgress) onProgress({ files: files.length, bytes });
  }
  const prefs = {};
  try {
    for (const k of PREFS) if (localStorage.getItem(k) != null) prefs[k] = localStorage.getItem(k);
  } catch {
    /* unavailable */
  }
  const doc = { format: FORMAT, version: 1, createdAt: Date.now(), app: appVersion, device: deviceName, files, prefs };
  const blob = await gzip(JSON.stringify(doc));
  const day = new Date().toISOString().slice(0, 10);
  return { blob, name: `local-llm-bench-backup-${day}.llmbackup`, files: files.length, bytes };
}

/** Reads a backup file without changing anything: {doc, summary: {files, bytes, chats, apps, createdAt, device}}. */
export async function inspect(file) {
  let doc;
  try {
    doc = JSON.parse(await gunzip(file));
  } catch {
    throw new Error("This isn't a Local LLM Bench backup (it couldn't be read).");
  }
  if (!doc || doc.format !== FORMAT || !Array.isArray(doc.files)) throw new Error("This isn't a Local LLM Bench backup.");
  const count = (re) => doc.files.filter((f) => re.test(f.path)).length;
  return {
    doc,
    summary: {
      files: doc.files.length,
      bytes: doc.files.reduce((a, f) => a + (f.size || 0), 0),
      chats: count(/^app\/chats\/(?!index\.json)[^/]+\.json$/),
      apps: new Set(doc.files.filter((f) => /^app\/apps\/[^/]+\//.test(f.path)).map((f) => f.path.split("/")[2])).size,
      createdAt: doc.createdAt,
      device: doc.device || "",
    },
  };
}

// Paths that must stay inside the app's storage: no "..", no absolute paths.
const safePath = (p) => typeof p === "string" && p && !p.startsWith("/") && !p.split("/").some((s) => s === ".." || s === "." || s === "") && !SKIP.has(p.split("/")[0]);

/**
 * Writes a backup's files into OPFS (adds and overwrites; deletes nothing).
 * Chat indexes are merged so chats already on this device stay listed.
 * onProgress({done, total}). Resolves to {files}.
 */
export async function restore(doc, { onProgress } = {}) {
  const files = doc.files.filter((f) => safePath(f.path));
  let done = 0;
  for (const f of files) {
    const parts = f.path.split("/");
    const name = parts.pop();
    const dir = await getDir(parts.join("/"), true);
    let data = f.enc === "base64" ? unb64(f.data) : f.data;
    // Lists of things with ids (the chat list, projects, themes…): keep this
    // device's entries and add the backup's, newest version winning.
    if (f.enc === "text" && f.path.endsWith(".json")) data = await mergeList(dir, name, data);
    const w = await (await dir.getFileHandle(name, { create: true })).createWritable();
    await w.write(data);
    await w.close();
    if (onProgress) onProgress({ done: ++done, total: files.length });
  }
  try {
    for (const [k, v] of Object.entries(doc.prefs || {})) if (PREFS.includes(k)) localStorage.setItem(k, v);
  } catch {
    /* unavailable */
  }
  return { files: files.length };
}

async function mergeList(dir, name, incoming) {
  let mine;
  try {
    mine = JSON.parse(await (await (await dir.getFileHandle(name)).getFile()).text());
  } catch {
    return incoming; // nothing here yet
  }
  let theirs = [];
  try {
    theirs = JSON.parse(incoming);
  } catch {
    return incoming;
  }
  const listOfIds = (a) => Array.isArray(a) && a.length && a.every((x) => x && typeof x === "object" && typeof x.id === "string");
  if (!listOfIds(mine) || !listOfIds(theirs)) return incoming;
  const byId = new Map(mine.map((c) => [c.id, c]));
  for (const c of theirs) {
    const have = byId.get(c.id);
    if (!have || (c.updatedAt || 0) >= (have.updatedAt || 0)) byId.set(c.id, c);
  }
  const out = [...byId.values()];
  if (out.every((x) => x.updatedAt != null)) out.sort((a, b) => b.updatedAt - a.updatedAt);
  return JSON.stringify(out);
}

// Documents attached to chats ("ask about this file"). Works with every model.
//
// The text is extracted on the device (plain text, Markdown, CSV, JSON, code,
// HTML, and PDF through pdf-text.js), split into passages of ~900 characters
// and saved under app/chat-docs/<chatId>/<id>.json.
//
// For each reply, the passages that best match the conversation are picked with
// BM25 keyword ranking and sent as a system message, sized to the model's
// context window. Small documents are sent whole. No embedding model is used:
// it would be another download and take GPU memory from the chat model.

import { readJSON, writeJSON, remove } from "./opfs.js";
import { pdfText } from "./pdf-text.js";

const DIR = "app/chat-docs";
const CHUNK = 900;
const MAX_FILE = 30 * 1048576; // bytes read from disk
const MAX_TEXT = 3_000_000; // characters kept
export const MAX_DOCS_PER_MESSAGE = 4;

export const TEXT_TYPES = /\.(txt|md|markdown|csv|tsv|json|jsonl|xml|html?|css|js|mjs|ts|tsx|jsx|py|rb|go|rs|java|kt|swift|c|h|cpp|hpp|cs|php|sh|sql|yaml|yml|toml|ini|log|tex|srt|vtt|rtf)$/i;
export const isDocument = (file) => /\.pdf$/i.test(file.name || "") || file.type === "application/pdf" || /^text\//.test(file.type) || /json|xml|javascript/.test(file.type) || TEXT_TYPES.test(file.name || "");

const uid = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
const pathOf = (chatId, id) => `${DIR}/${chatId}/${id}.json`;

function htmlToText(html) {
  const doc = new DOMParser().parseFromString(html, "text/html");
  doc.querySelectorAll("script,style,noscript").forEach((n) => n.remove());
  return (doc.body ? doc.body.innerText || doc.body.textContent : "") || "";
}

/** Reads a File into plain text. Throws with a readable message when it can't. */
export async function extract(file) {
  if (file.size > MAX_FILE) throw new Error(`${file.name} is too big (over ${MAX_FILE / 1048576} MB).`);
  let text;
  if (/\.pdf$/i.test(file.name) || file.type === "application/pdf") {
    text = await pdfText(await file.arrayBuffer());
    // Little or mostly unreadable text: a scan, or an encoding this reader doesn't handle.
    const letters = (text.match(/[\p{L}\p{N}]/gu) || []).length;
    if (letters < 40 || letters / Math.max(1, text.length) < 0.4)
      throw new Error(`Couldn't read the text in ${file.name}. It may be a scan (pictures of pages) or use an unusual font encoding. Copy the text and paste it into the message instead.`);
  } else if (/\.html?$/i.test(file.name) || file.type === "text/html") text = htmlToText(await file.text());
  else text = await file.text();
  text = text.replace(/\r\n?/g, "\n").replace(/\u0000/g, "");
  if (!text.trim()) throw new Error(`${file.name} has no text.`);
  return text.length > MAX_TEXT ? text.slice(0, MAX_TEXT) : text;
}

/** Splits text into passages of about CHUNK characters, on paragraph or sentence boundaries. */
export function chunk(text) {
  const parts = [];
  let cur = "";
  for (const para of text.split(/\n\s*\n/)) {
    const p = para.trim();
    if (!p) continue;
    if (cur && cur.length + p.length + 2 > CHUNK) {
      parts.push(cur);
      cur = "";
    }
    if (p.length <= CHUNK) cur = cur ? cur + "\n\n" + p : p;
    else {
      // A long paragraph: cut at sentence ends.
      for (const s of p.match(/[^.!?\n]+[.!?]*\s*|\n/g) || [p]) {
        if (cur.length + s.length > CHUNK && cur) {
          parts.push(cur);
          cur = "";
        }
        cur += s.length > CHUNK * 2 ? s.slice(0, CHUNK * 2) : s;
      }
    }
  }
  if (cur.trim()) parts.push(cur);
  return parts.map((s) => s.trim()).filter(Boolean);
}

/** Saves an extracted document for a chat. Resolves to the reference kept on the message. */
export async function save(chatId, { name, text }) {
  const id = uid();
  const chunks = chunk(text);
  await writeJSON(pathOf(chatId, id), { id, name, chars: text.length, at: Date.now(), chunks });
  return { id, name, chars: text.length, passages: chunks.length };
}

export const read = (chatId, id) => readJSON(pathOf(chatId, id));

export async function removeChat(chatId) {
  await remove(`${DIR}/${chatId}`, true);
}
export async function removeDocs(chatId, refs) {
  for (const r of refs || []) {
    try {
      await remove(pathOf(chatId, r.id));
    } catch {
      /* already gone */
    }
  }
}
export async function removeAll() {
  await remove(DIR, true);
}

// ---------- retrieval ----------
const STOP = new Set("a an the and or but if of to in on at by for with from as is are was were be been it its this that these those i you he she we they me my your our their what which who whom how why when where do does did can could should would will shall may might not no yes so than then there here about into over under up down out more most some any all each".split(" "));
const terms = (s) => (s.toLowerCase().normalize("NFKD").match(/[\p{L}\p{N}]+/gu) || []).filter((w) => w.length > 1 && !STOP.has(w));

function bm25(passages, query) {
  const q = [...new Set(terms(query))];
  if (!q.length) return passages.map(() => 0);
  const docs = passages.map((p) => terms(p.text));
  const avg = docs.reduce((a, d) => a + d.length, 0) / Math.max(1, docs.length);
  const df = new Map();
  for (const d of docs) for (const w of new Set(d)) df.set(w, (df.get(w) || 0) + 1);
  const N = docs.length;
  return docs.map((d) => {
    const tf = new Map();
    for (const w of d) tf.set(w, (tf.get(w) || 0) + 1);
    let score = 0;
    for (const w of q) {
      const f = tf.get(w);
      if (!f) continue;
      const idf = Math.log(1 + (N - df.get(w) + 0.5) / (df.get(w) + 0.5));
      score += (idf * f * 2.2) / (f + 1.2 * (0.25 + 0.75 * (d.length / avg)));
    }
    return score;
  });
}

/**
 * The document text to send with a reply: whole documents when they fit in
 * budgetChars, otherwise the passages that best match `query`, in document order.
 * refs: [{id, name}] (every document in the chat). Resolves to a string or "".
 */
export async function contextFor(chatId, refs, query, budgetChars) {
  if (!refs || !refs.length) return "";
  const docs = [];
  for (const r of refs) {
    const d = await read(chatId, r.id).catch(() => null);
    if (d) docs.push(d);
  }
  if (!docs.length) return "";
  const total = docs.reduce((a, d) => a + d.chunks.reduce((b, c) => b + c.length + 2, 0), 0);
  if (total <= budgetChars) return docs.map((d) => `=== ${d.name} ===\n${d.chunks.join("\n\n")}`).join("\n\n");
  const passages = docs.flatMap((d, di) => d.chunks.map((text, i) => ({ di, i, text })));
  const scores = bm25(passages, query);
  const ranked = passages.map((p, k) => ({ ...p, score: scores[k] })).sort((a, b) => b.score - a.score || a.di - b.di || a.i - b.i);
  // No keyword matches (e.g. "summarize this"): take the start of each document.
  const picked = [];
  let used = 0;
  for (const p of ranked) {
    if (used + p.text.length + 40 > budgetChars) continue;
    picked.push(p);
    used += p.text.length + 40;
  }
  picked.sort((a, b) => a.di - b.di || a.i - b.i);
  return picked.map((p) => `=== ${docs[p.di].name}, passage ${p.i + 1} of ${docs[p.di].chunks.length} ===\n${p.text}`).join("\n\n");
}

/** Every document attached anywhere in a chat: [{id, name, chars}] (newest last). */
export const docsInChat = (messages) => messages.flatMap((m) => m.docs || []);

/** The system message that carries document text for a reply, or null. */
export async function systemMessage(chatId, messages, contextWindow) {
  const refs = docsInChat(messages);
  if (!refs.length) return null;
  // About 35% of the context window for documents (~3.5 characters per token).
  const budget = Math.max(1500, Math.round((contextWindow || 4096) * 0.35 * 3.5));
  const recentUser = messages.filter((m) => m.role === "user").slice(-2).map((m) => m.content || "").join(" ");
  const text = await contextFor(chatId, refs, recentUser, budget);
  if (!text) return null;
  return {
    role: "system",
    content: `The user attached ${refs.length === 1 ? "a document" : refs.length + " documents"} (${refs.map((r) => r.name).join(", ")}). ${text.includes("passage") ? "These are the passages most relevant to the conversation" : "Here is the full text"}. Answer from them when they're relevant, and say so when they don't contain the answer.\n\n${text}`,
  };
}

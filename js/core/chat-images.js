// Images attached to chat messages (for vision models such as Phi-3.5 Vision).
//   app/chat-images/<chatId>/<imageId>.jpg
// A user message keeps only references: images: [{id, w, h}]. The pictures are
// downscaled when attached (longest side 1344 px, JPEG) so they stay small.
//
// Sending to the model: a vision model gets the newest image in the chat as an
// OpenAI-style image_url part (Phi-3.5 Vision turns each image into ~1,900
// tokens of its 4,096-token context, so older images become "[image]").
// Models that can't see images get "[image]" placeholders only.
import { writeBlob, readFile, remove } from "./opfs.js";

const DIR = "app/chat-images";
export const MAX_SIDE = 1344;
export const MAX_PER_MESSAGE = 1;
const urlCache = new Map(); // "chat/id" -> object URL (for display)

const uid = () => (crypto.randomUUID ? crypto.randomUUID() : Date.now().toString(36) + Math.random().toString(36).slice(2)).slice(0, 12);
const pathOf = (chatId, id) => `${DIR}/${chatId}/${id}.jpg`;

async function decode(file) {
  if (typeof createImageBitmap === "function") {
    try {
      return await createImageBitmap(file, { imageOrientation: "from-image" });
    } catch {
      /* fall back to <img> (e.g. HEIC in Safari) */
    }
  }
  const url = URL.createObjectURL(file);
  try {
    const img = new Image();
    img.src = url;
    await img.decode();
    return img;
  } finally {
    URL.revokeObjectURL(url);
  }
}

/** Downscales a picked/pasted/dropped image to a JPEG Blob. Resolves to {blob, w, h}. */
export async function prepare(file) {
  if (!file || !/^image\//.test(file.type || "image/")) throw new Error("That file isn't an image.");
  const src = await decode(file);
  const sw = src.width || src.naturalWidth;
  const sh = src.height || src.naturalHeight;
  if (!sw || !sh) throw new Error("Couldn't read that image.");
  const scale = Math.min(1, MAX_SIDE / Math.max(sw, sh));
  const w = Math.max(1, Math.round(sw * scale));
  const h = Math.max(1, Math.round(sh * scale));
  const canvas = typeof OffscreenCanvas !== "undefined" ? new OffscreenCanvas(w, h) : Object.assign(document.createElement("canvas"), { width: w, height: h });
  const ctx = canvas.getContext("2d");
  ctx.fillStyle = "#ffffff"; // transparent PNGs: white, not black, behind them
  ctx.fillRect(0, 0, w, h);
  ctx.drawImage(src, 0, 0, w, h);
  if (src.close) src.close();
  const blob = canvas.convertToBlob ? await canvas.convertToBlob({ type: "image/jpeg", quality: 0.85 }) : await new Promise((r) => canvas.toBlob(r, "image/jpeg", 0.85));
  return { blob, w, h };
}

/** Saves a prepared image for a chat. Resolves to the reference {id, w, h} kept on the message. */
export async function save(chatId, { blob, w, h }) {
  const id = uid();
  await writeBlob(pathOf(chatId, id), blob);
  return { id, w, h };
}

/** Object URL for showing an image (null if the file is gone). */
export async function displayUrl(chatId, id) {
  const key = `${chatId}/${id}`;
  if (urlCache.has(key)) return urlCache.get(key);
  const file = await readFile(pathOf(chatId, id));
  if (!file) return null;
  const url = URL.createObjectURL(file);
  urlCache.set(key, url);
  return url;
}

async function dataUrl(chatId, id) {
  const file = await readFile(pathOf(chatId, id));
  if (!file) return null;
  return new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(r.result);
    r.onerror = () => reject(r.error);
    r.readAsDataURL(file);
  });
}

export async function removeChat(chatId) {
  for (const key of [...urlCache.keys()]) if (key.startsWith(chatId + "/")) (URL.revokeObjectURL(urlCache.get(key)), urlCache.delete(key));
  await remove(`${DIR}/${chatId}`, true);
}

/** Deletes the images of messages that were removed from a chat (edit and resend). */
export async function removeImages(chatId, refs) {
  for (const ref of refs || []) {
    const key = `${chatId}/${ref.id}`;
    if (urlCache.has(key)) (URL.revokeObjectURL(urlCache.get(key)), urlCache.delete(key));
    try {
      await remove(pathOf(chatId, ref.id));
    } catch {
      /* already gone */
    }
  }
}

export async function removeAll() {
  for (const url of urlCache.values()) URL.revokeObjectURL(url);
  urlCache.clear();
  await remove(DIR, true);
}

/**
 * Chat messages -> messages for the model. vision: the loaded model reads images.
 * Text-only messages stay strings (WebLLM rejects arrays for text-only models).
 */
export async function toModelMessages(chatId, messages, { vision = false } = {}) {
  let newest = -1;
  if (vision) for (let i = messages.length - 1; i >= 0; i--) if (messages[i].images && messages[i].images.length) {
    newest = i;
    break;
  }
  const out = [];
  for (let i = 0; i < messages.length; i++) {
    const m = messages[i];
    const imgs = m.images || [];
    if (!imgs.length) {
      // A message with only a document attached asks about it.
      const docOnly = !m.content && m.docs && m.docs.length;
      out.push({ role: m.role, content: docOnly ? `Summarize ${m.docs.length === 1 ? "the attached document" : "the attached documents"}.` : m.content });
      continue;
    }
    if (i === newest) {
      const parts = [];
      for (const ref of imgs.slice(0, MAX_PER_MESSAGE)) {
        const url = await dataUrl(chatId, ref.id);
        if (url) parts.push({ type: "image_url", image_url: { url } });
      }
      if (parts.length) {
        out.push({ role: m.role, content: [...parts, { type: "text", text: m.content || "Describe this image." }] });
        continue;
      }
    }
    const note = vision ? "[an earlier image]" : "[an image this model can't see]";
    out.push({ role: m.role, content: `${note}${m.content ? "\n" + m.content : ""}` });
  }
  return out;
}

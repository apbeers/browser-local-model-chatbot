// Attachments in the message box: images (for models that read images, such as
// Phi-3.5 Vision) and documents (text, Markdown, code, CSV, JSON, HTML, PDF; any
// model). Pick with the attach button, paste, or drop onto the message box.
// Images are downscaled and documents read right away; both are saved with the
// chat when the message is sent (core/chat-images.js, core/chat-docs.js).
import { app } from "../../core/api.js";
import { $ } from "../state.js";
import { h, iconBtn, toast } from "../dom.js";

let pending = []; // [{kind: "image", blob, w, h, url} | {kind: "doc", name, text}]

const DOC_ACCEPT = ".pdf,.txt,.md,.markdown,.csv,.tsv,.json,.jsonl,.xml,.html,.htm,.css,.js,.mjs,.ts,.tsx,.jsx,.py,.rb,.go,.rs,.java,.kt,.swift,.c,.h,.cpp,.hpp,.cs,.php,.sh,.sql,.yaml,.yml,.toml,.ini,.log,.tex,.srt,.vtt,text/*,application/pdf,application/json";
const isImage = (f) => /^image\//.test(f.type) || /\.(heic|heif|jpe?g|png|webp|gif|bmp)$/i.test(f.name || "");

/** The model selected in the chat's model menu reads images. */
export function visionSelected() {
  const id = $("modelSelect") && $("modelSelect").value;
  const m = id && app.catalog ? app.models.findModel(app.catalog, id) : null;
  return !!(m && m.vision);
}

const fmtChars = (n) => (n >= 1e6 ? (n / 1e6).toFixed(1) + "M" : n >= 1000 ? Math.round(n / 1000) + "k" : n) + " characters";

function renderTray() {
  const tray = $("attachTray");
  tray.hidden = !pending.length;
  tray.replaceChildren(
    ...pending.map((p) => {
      const remove = iconBtn("x", p.kind === "image" ? "Remove image" : `Remove ${p.name}`, () => {
        if (p.url) URL.revokeObjectURL(p.url);
        pending = pending.filter((x) => x !== p);
        renderTray();
      }, "icon-btn sm attach-remove");
      if (p.kind === "image") return h("div", { class: "attach-item" }, h("img", { src: p.url, alt: "Attached image", width: p.w, height: p.h }), remove);
      return h("div", { class: "attach-item attach-doc", title: p.name }, h("span", { class: "attach-doc-name" }, p.name), h("small", null, fmtChars(p.text.length)), remove);
    }),
  );
}

export function updateAttachButton() {
  const vision = visionSelected();
  const btn = $("attachBtn");
  btn.hidden = false;
  const label = vision ? "Attach an image or a document" : "Attach a document (text, PDF, code…)";
  btn.setAttribute("aria-label", label);
  btn.title = label;
  $("fileInput").accept = vision ? "image/*," + DOC_ACCEPT : DOC_ACCEPT;
  // Switching to a model that can't see images: drop pending images, keep documents.
  if (!vision && pending.some((p) => p.kind === "image")) {
    for (const p of pending) if (p.url) URL.revokeObjectURL(p.url);
    pending = pending.filter((p) => p.kind !== "image");
    renderTray();
  }
}

async function add(files) {
  files = [...files];
  const images = files.filter(isImage);
  const docs = files.filter((f) => !isImage(f) && app.chatDocs.isDocument(f));
  const other = files.filter((f) => !isImage(f) && !app.chatDocs.isDocument(f));
  if (other.length) toast(`Can't read ${other.map((f) => f.name).join(", ")}: attach text, Markdown, code, CSV, JSON, HTML or PDF files.`, 5000);
  if (images.length) {
    if (!visionSelected()) toast("This model can't read images. Pick one marked “reads images”, like Phi-3.5 Vision.", 5000);
    else {
      const max = app.chatImages.MAX_PER_MESSAGE;
      if (images.length > max || pending.some((p) => p.kind === "image")) toast("One image per message: the model reads one at a time.");
      try {
        const img = await app.chatImages.prepare(images[0]);
        for (const p of pending) if (p.kind === "image") URL.revokeObjectURL(p.url);
        pending = pending.filter((p) => p.kind !== "image");
        pending.unshift({ kind: "image", ...img, url: URL.createObjectURL(img.blob) });
        app.emit("usage", { event: "image-attached" });
      } catch (err) {
        toast(err.message || "Couldn't read that image.");
      }
    }
  }
  const maxDocs = app.chatDocs.MAX_DOCS_PER_MESSAGE;
  for (const f of docs) {
    if (pending.filter((p) => p.kind === "doc").length >= maxDocs) {
      toast(`Up to ${maxDocs} documents per message.`);
      break;
    }
    try {
      const text = await app.chatDocs.extract(f);
      pending.push({ kind: "doc", name: f.name, text });
      app.emit("usage", { event: "document-attached", type: (f.name.split(".").pop() || "").toLowerCase() });
    } catch (err) {
      toast(err.message || `Couldn't read ${f.name}.`, 7000);
    }
  }
  renderTray();
}

export const hasPending = () => pending.length > 0;

/** Removes everything from the tray: {images: [{blob, w, h}], docs: [{name, text}]}. */
export function takePending() {
  const out = {
    images: pending.filter((p) => p.kind === "image").map(({ blob, w, h }) => ({ blob, w, h })),
    docs: pending.filter((p) => p.kind === "doc").map(({ name, text }) => ({ name, text })),
  };
  for (const p of pending) if (p.url) URL.revokeObjectURL(p.url);
  pending = [];
  renderTray();
  return out;
}

export function initAttachments() {
  const input = $("fileInput");
  input.multiple = true;
  $("attachBtn").onclick = () => input.click();
  input.onchange = () => {
    add(input.files);
    input.value = "";
  };
  $("prompt").addEventListener("paste", (e) => {
    const files = [...(e.clipboardData ? e.clipboardData.files : [])];
    if (files.length) {
      e.preventDefault();
      add(files);
    }
  });
  const composer = $("composer");
  composer.addEventListener("dragover", (e) => {
    if ([...(e.dataTransfer ? e.dataTransfer.types : [])].includes("Files")) {
      e.preventDefault();
      composer.classList.add("drag-over");
    }
  });
  composer.addEventListener("dragleave", () => composer.classList.remove("drag-over"));
  composer.addEventListener("drop", (e) => {
    composer.classList.remove("drag-over");
    if (e.dataTransfer && e.dataTransfer.files.length) {
      e.preventDefault();
      add(e.dataTransfer.files);
    }
  });
  app.on("model-selected", updateAttachButton);
  app.on("models-changed", () => setTimeout(updateAttachButton, 0)); // after the menu is rebuilt
  app.llm.addEventListener("loaded", updateAttachButton);
  updateAttachButton();
}

// Image attachments in the message box, for models that read images (vision
// models such as Phi-3.5 Vision). Pick with the image button, paste, or drop
// onto the message box. The image is downscaled right away; it's saved with the
// chat when the message is sent (core/chat-images.js).
import { app } from "../../core/api.js";
import { $ } from "../state.js";
import { h, iconBtn, toast } from "../dom.js";

let pending = []; // [{blob, w, h, url}]

/** The model selected in the chat's model menu reads images. */
export function visionSelected() {
  const id = $("modelSelect") && $("modelSelect").value;
  const m = id && app.catalog ? app.models.findModel(app.catalog, id) : null;
  return !!(m && m.vision);
}

function renderTray() {
  const tray = $("attachTray");
  tray.hidden = !pending.length;
  tray.replaceChildren(
    ...pending.map((p, i) =>
      h(
        "div",
        { class: "attach-item" },
        h("img", { src: p.url, alt: "Attached image", width: p.w, height: p.h }),
        iconBtn("x", "Remove image", () => {
          URL.revokeObjectURL(p.url);
          pending.splice(i, 1);
          renderTray();
        }, "icon-btn sm attach-remove"),
      ),
    ),
  );
}

export function updateAttachButton() {
  const on = visionSelected();
  $("attachBtn").hidden = !on;
  if (!on && pending.length) clearPending();
}

async function add(files) {
  const images = [...files].filter((f) => /^image\//.test(f.type) || /\.(heic|heif|jpe?g|png|webp|gif|bmp)$/i.test(f.name || ""));
  if (!images.length) return;
  if (!visionSelected()) {
    toast("This model can't read images. Pick one marked “reads images”, like Phi-3.5 Vision.", 5000);
    return;
  }
  const max = app.chatImages.MAX_PER_MESSAGE;
  if (images.length > max || pending.length) toast(max === 1 ? "One image per message: the model reads one at a time." : `Up to ${max} images per message.`);
  try {
    const img = await app.chatImages.prepare(images[0]);
    clearPending();
    pending.push({ ...img, url: URL.createObjectURL(img.blob) });
    renderTray();
    app.emit("usage", { event: "image-attached" });
  } catch (err) {
    toast(err.message || "Couldn't read that image.");
  }
}

export const hasPending = () => pending.length > 0;

/** Removes the pending images from the tray and returns them ({blob, w, h}). */
export function takePending() {
  const out = pending.map(({ blob, w, h }) => ({ blob, w, h }));
  clearPending();
  return out;
}

function clearPending() {
  for (const p of pending) URL.revokeObjectURL(p.url);
  pending = [];
  renderTray();
}

export function initAttachments() {
  const input = $("fileInput");
  $("attachBtn").onclick = () => input.click();
  input.onchange = () => {
    add(input.files);
    input.value = "";
  };
  $("prompt").addEventListener("paste", (e) => {
    const files = [...(e.clipboardData ? e.clipboardData.files : [])];
    if (files.some((f) => /^image\//.test(f.type))) {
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

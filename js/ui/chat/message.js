// Renders one chat message. User messages are plain text; assistant messages
// are Markdown with a row of stats underneath.
import { h, iconBtn, icons, toast, fmtNum, fmtMs, modal } from "../dom.js";
import { app } from "../../core/api.js";
import { renderMarkdown } from "../markdown.js";
import { speak, canSpeak } from "./voice.js";

// The stats line under an assistant reply, as a list of short strings.
export function metaParts(m) {
  const st = m.stats;
  const parts = [];
  if (m.modelLabel) parts.push(m.modelLabel);
  if (!st) return parts;
  if (st.completionTokens != null) parts.push(`${st.completionTokens} tok`);
  if (st.decodeTps != null) parts.push(`${fmtNum(st.decodeTps)} tok/s`);
  if (st.prefillTps != null) parts.push(`prefill ${fmtNum(st.prefillTps, 0)} tok/s`);
  if (st.ttftMs != null) parts.push(`TTFT ${fmtMs(st.ttftMs)}`);
  if (st.contextTokens != null && st.contextWindow) parts.push(`ctx ${st.contextTokens}/${st.contextWindow}`);
  if (st.finishReason === "length") parts.push("hit length limit");
  if (st.finishReason === "interrupted") parts.push("stopped");
  if (st.droppedMessages) parts.push(`${st.droppedMessages} old msg summarized`);
  if (m.continued) parts.push("continued");
  return parts;
}

// Thumbnails of a message's images (loaded from the device); tap to enlarge.
function imagesEl(chatId, images) {
  return h(
    "div",
    { class: "msg-images" },
    images.map((ref) => {
      const img = h("img", { alt: "Attached image", width: ref.w, height: ref.h, loading: "lazy" });
      app.chatImages.displayUrl(chatId, ref.id).then((url) => {
        if (url) img.src = url;
        else img.replaceWith(h("span", { class: "note" }, "[image deleted]"));
      });
      img.onclick = () => img.src && modal("Image", h("img", { src: img.src, alt: "Attached image", class: "msg-image-full" }));
      return img;
    }),
  );
}

// Documents attached to a message; tap one to see its text.
function docsEl(chatId, docs) {
  return h(
    "div",
    { class: "msg-docs" },
    docs.map((d) =>
      h(
        "button",
        {
          class: "msg-doc",
          type: "button",
          title: d.name,
          onclick: async () => {
            const doc = await app.chatDocs.read(chatId, d.id).catch(() => null);
            if (!doc) return toast("This document was deleted.");
            const text = doc.chunks.join("\n\n");
            modal(d.name, h("div", null, h("p", { class: "note" }, `${doc.chars.toLocaleString()} characters in ${doc.chunks.length} passages. The model gets the whole text when it fits, otherwise the passages that match the conversation.`), h("pre", { class: "storage-view" }, text.length > 60000 ? text.slice(0, 60000) + "\n…" : text)));
          },
        },
        h("span", { html: icons.file }),
        h("span", null, d.name),
      ),
    ),
  );
}

// A user message with an Edit button: editing swaps the bubble for a text box;
// "Send" calls onEdit(newText), which replaces the replies after it.
function userEl(m, chatId, onEdit) {
  const el = h("div", { class: "msg msg-user" });
  const show = () => {
    el.replaceChildren(
      ...[
        m.images && m.images.length && chatId ? imagesEl(chatId, m.images) : null,
        m.docs && m.docs.length && chatId ? docsEl(chatId, m.docs) : null,
        m.content ? h("div", { class: "bubble" }, m.content) : null,
        onEdit ? h("div", { class: "msg-meta msg-user-meta" }, m.editedAt ? h("span", null, "edited") : null, iconBtn("edit", "Edit and resend", edit)) : null,
      ].filter(Boolean),
    );
  };
  const edit = () => {
    const box = h("textarea", { class: "input msg-edit", rows: 3, "aria-label": "Edit message" });
    box.value = m.content || "";
    const send = () => onEdit(box.value);
    box.addEventListener("keydown", (e) => {
      if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) send();
      if (e.key === "Escape") show();
    });
    el.replaceChildren(
      ...[m.images && m.images.length && chatId ? imagesEl(chatId, m.images) : null].filter(Boolean),
      box,
      h(
        "div",
        { class: "row msg-edit-actions" },
        h("span", { class: "note spacer" }, "Replies after this message are replaced."),
        h("button", { class: "btn btn-sm", type: "button", onclick: show }, "Cancel"),
        h("button", { class: "btn btn-sm btn-primary", type: "button", onclick: send }, "Send"),
      ),
    );
    box.focus();
    box.setSelectionRange(box.value.length, box.value.length);
  };
  show();
  return el;
}

// m: a message object. opts: chatId (for images); onRegenerate, onContinue and
// onEdit add those buttons when given.
export function messageEl(m, { onRegenerate, onContinue, onEdit, chatId } = {}) {
  if (m.role === "user") return userEl(m, chatId, onEdit);
  const meta = h(
    "div",
    { class: "msg-meta" },
    iconBtn("copy", "Copy reply", async () => {
      try {
        await navigator.clipboard.writeText(m.content);
        toast("Copied");
      } catch {
        toast("Copy failed");
      }
    }),
    canSpeak() && m.content ? iconBtn("speaker", "Read aloud", (e) => speak(m.content, e.currentTarget)) : null,
    onRegenerate ? iconBtn("redo", "Regenerate", onRegenerate) : null,
    onContinue ? h("button", { class: "btn btn-sm msg-continue", type: "button", onclick: onContinue }, "Continue") : null,
    metaParts(m).map((p) => h("span", null, p)),
  );
  return h(
    "div",
    { class: "msg msg-assistant" },
    m.tools && m.tools.length ? toolsEl(m.tools) : null,
    h("div", { class: "bubble", html: renderMarkdown(m.content) }),
    m.error ? h("div", { class: "msg-error" }, "Error: " + m.error) : null,
    meta,
  );
}

// "Used 2 tools" with each call's input and result.
export function toolsEl(calls) {
  return h(
    "details",
    { class: "tool-calls" },
    h("summary", null, `Used ${calls.length} tool${calls.length === 1 ? "" : "s"}: ${calls.map((c) => c.tool).join(", ")}`),
    calls.map((c) => h("div", { class: "tool-call" }, h("div", { class: "mono" }, `${c.tool}(${JSON.stringify(c.input)})`), c.result ? h("pre", null, c.result) : h("div", { class: "note" }, "running…"))),
  );
}

// A placeholder assistant message that fills in while the reply streams.
export function streamingEl(modelLabel) {
  const bubble = h("div", { class: "bubble cursor" });
  const status = h("span", null, "Prefilling…");
  const toolBox = h("div");
  const calls = [];
  const el = h("div", { class: "msg msg-assistant" }, toolBox, bubble, h("div", { class: "msg-meta" }, h("span", null, modelLabel), status));
  return {
    el,
    update(text, liveText) {
      bubble.innerHTML = renderMarkdown(text);
      status.textContent = liveText;
    },
    // s = {tool, input, status, result}
    setTools(s) {
      const i = calls.findIndex((c) => c.tool === s.tool && c.input === s.input);
      if (i >= 0) calls[i] = s;
      else calls.push(s);
      toolBox.replaceChildren(toolsEl(calls));
      toolBox.firstChild.open = true;
    },
  };
}

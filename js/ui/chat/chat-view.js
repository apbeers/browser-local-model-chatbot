// The chat screen: opening a chat, sending messages, streaming replies.
// Messages sent to the model = project instructions (as a "system" message,
// if the chat's project has any) + the chat's messages.
import { app } from "../../core/api.js";
import { state, $ } from "../state.js";
import { h, toast, fmtNum } from "../dom.js";
import { messageEl, streamingEl } from "./message.js";
import { emptyState } from "./empty-state.js";
import { renderStats } from "./stats-strip.js";
import { loadModel, selectModel } from "./model-picker.js";
import { editProject } from "./chat-actions.js";
import { initAttachments, hasPending, takePending } from "./attachments.js";
import { initVoice } from "./voice.js";

export function showBanner(text, error = false) {
  const b = $("banner");
  $("bannerText").textContent = text;
  b.classList.toggle("error", error);
  b.hidden = false;
}
export function hideBanner() {
  $("banner").hidden = true;
}

function autosize() {
  const p = $("prompt");
  p.style.height = "auto";
  p.style.height = Math.min(p.scrollHeight, window.innerHeight * 0.4) + "px";
}

export function initChatView() {
  watchUserScroll();
  initAttachments();
  initVoice();
  $("composer").addEventListener("submit", (e) => {
    e.preventDefault();
    if (app.llm.state === "generating") app.llm.interrupt();
    else send($("prompt").value);
  });
  $("prompt").addEventListener("input", autosize);
  $("prompt").addEventListener("keydown", (e) => {
    const touch = matchMedia("(pointer: coarse)").matches;
    if (e.key === "Enter" && !e.shiftKey && !touch && !e.isComposing) {
      e.preventDefault();
      $("composer").requestSubmit();
    }
  });
  $("toolsSelect").addEventListener("change", async () => {
    const chat = state.chat;
    chat.toolsMode = $("toolsSelect").value;
    if (chat.messages.length) await app.chats.updateChat(chat.id, { toolsMode: chat.toolsMode });
    app.emit("usage", { event: "tools-mode", mode: chat.toolsMode });
  });
  // Models unloaded automatically to free GPU memory.
  app.llm.addEventListener("auto-unloaded", (e) => showBanner(`${e.detail.model.label}: ${e.detail.reason} It loads again when you send a message.`));
  app.llm.addEventListener("freed-memory", (e) => toast(`Unloaded ${e.detail.models.join(", ")} in another window to free GPU memory.`, 5000));
  app.llm.addEventListener("state", () => {
    const gen = app.llm.state === "generating";
    $("sendBtn").classList.toggle("stop", gen);
    $("sendBtn").setAttribute("aria-label", gen ? "Stop" : "Send");
    $("sendBtn").disabled = app.llm.state === "loading";
  });
}

// Opens chat `id`, or a new empty chat when id is null.
export async function showChat(id) {
  if (id && (!state.chat || state.chat.id !== id)) {
    const chat = await app.chats.openChat(id);
    if (!chat) {
      toast("Chat not found");
      location.hash = "#/chat";
      return;
    }
    state.chat = chat;
  } else if (!id && (!state.chat || state.chat.messages.length)) {
    state.chat = app.chats.newChat({ projectId: state.newChatProject });
    const p = await app.projects.getProject(state.newChatProject);
    if (p && p.defaultModel) selectModel(p.defaultModel);
  }
  app.currentChatId = state.chat.id;
  await recoverPartialReply(state.chat);
  await syncToolsSelect();
  $("title").textContent = state.chat.messages.length ? state.chat.title : "Chat";
  await renderProjectBar();
  renderMessages();
  renderStats();
}

// A reply is saved as chat.pending every few seconds while it streams. If the
// page closed (iOS often kills it in the background), keep what arrived.
let generatingChatId = null;
async function recoverPartialReply(chat) {
  if (!chat.pending || generatingChatId === chat.id) return;
  const p = chat.pending;
  delete chat.pending;
  if (p.content) {
    chat.messages.push({ role: "assistant", content: p.content, at: p.at, model: p.model, modelLabel: p.modelLabel, error: "The page closed before this reply finished.", stats: { finishReason: "interrupted" } });
  }
  await app.chats.saveChat(chat);
}

// The chat's tool mode, else its project's, else the app setting.
async function toolsModeFor(chat) {
  if (chat.toolsMode) return chat.toolsMode;
  const p = await app.projects.getProject(chat.projectId);
  if (p && p.toolsMode) return p.toolsMode;
  return (await app.settings.get()).toolsMode || "off";
}
async function syncToolsSelect() {
  $("toolsSelect").value = await toolsModeFor(state.chat);
}

async function renderProjectBar() {
  const bar = $("projectBar");
  const p = await app.projects.getProject(state.chat && state.chat.projectId);
  bar.hidden = !p;
  if (!p) return;
  bar.replaceChildren(
    ...[
      h("span", null, "Project: ", h("strong", null, p.name)),
      p.instructions ? h("span", { class: "muted" }, " · instructions on") : null,
      h("button", { class: "md-copy", type: "button", onclick: () => editProject(p).then(renderProjectBar) }, "Edit"),
    ].filter(Boolean), // replaceChildren would show a null as the text "null"
  );
}

// afterReply: a reply just finished; keep the reader's place if they scrolled away.
function renderMessages({ afterReply = false } = {}) {
  const box = $("messages");
  const chat = state.chat;
  if (!chat.messages.length) {
    app.projects.getProject(chat.projectId).then((project) => {
      if (state.chat === chat && !chat.messages.length)
        box.replaceChildren(
          emptyState({
            project,
            onPick: (t) => send(t),
          }),
        );
    });
    return;
  }
  const last = chat.messages.length - 1;
  const s = scroller();
  const top = s.scrollTop;
  const lastAssistant = chat.messages[last] && chat.messages[last].role === "assistant" ? chat.messages[last] : null;
  const canContinue = lastAssistant && lastAssistant.content && lastAssistant.stats && ["length", "interrupted"].includes(lastAssistant.stats.finishReason);
  const { start } = app.chatSummary.visibleRange(chat);
  box.replaceChildren(
    ...chat.messages.map((m, i) => {
      const el = messageEl(m, {
        chatId: chat.id,
        onRegenerate: i === last && m.role === "assistant" ? regenerate : null,
        onContinue: i === last && canContinue ? continueReply : null,
        onEdit: m.role === "user" ? (text) => editAndResend(i, text) : null,
      });
      if (start && i === start) return [h("div", { class: "summary-note", title: chat.summary.text }, "Earlier messages are summarized for the model (they no longer fit its memory). Tap to read the summary."), el];
      return el;
    }).flat(),
  );
  const note = box.querySelector(".summary-note");
  if (note) note.onclick = () => toast(chat.summary.text, 12000);
  if (afterReply && !follow) s.scrollTop = top;
  else scrollToBottom();
}

// On phones the whole page scrolls (so Safari's glass bars show the app
// behind them); on bigger screens the message list scrolls by itself.
const scroller = () => (getComputedStyle($("messages")).overflowY === "visible" ? document.scrollingElement : $("messages"));
const nearBottom = (px = 120) => {
  const s = scroller();
  return s.scrollHeight - s.scrollTop - s.clientHeight < px;
};
// While a reply streams in, the chat follows it only until you scroll. Your
// scrolling always wins:
// - touch: auto-scroll pauses the moment a finger touches the screen, and when
//   the swipe (and its momentum) has settled, following resumes only if you're
//   at the very bottom;
// - wheel/trackpad, keys and the scrollbar: any move up stops following, and
//   scrolling back down to the very bottom resumes it.
// The "Latest" button jumps back down and follows again.
let follow = true;
let lastTop = 0; // where the scroller was after the last scroll we saw
let ownScroll = -1; // scrollTop we set ourselves (its scroll event is ignored)
let touchPause = false; // a finger is down, or a swipe is still gliding
let settleTimer = null;
let touchFollow = false; // following when the touch began
let touchMovedUp = false; // the touch scrolled up
const scrollToBottom = (force = true) => {
  if (!force && (!follow || touchPause || glide)) return;
  const s = scroller();
  s.scrollTop = s.scrollHeight;
  ownScroll = lastTop = s.scrollTop;
  follow = true;
  if (force) touchPause = false;
  updateJump();
};
// "Latest" button: a quick smooth glide to the bottom (about 0.2–0.5 s, longer
// for longer distances) that keeps up with text still arriving, then follows.
// Touching or scrolling during the glide cancels it.
let glide = null;
function glideToBottom() {
  cancelGlide();
  const s = scroller();
  const from = s.scrollTop;
  const dist = s.scrollHeight - s.clientHeight - from;
  if (dist < 4 || matchMedia("(prefers-reduced-motion: reduce)").matches) return scrollToBottom(true);
  const ms = Math.min(500, 200 + dist * 0.06);
  const t0 = performance.now();
  const ease = (x) => 1 - Math.pow(1 - x, 3);
  $("jumpLatest").hidden = true;
  const step = (now) => {
    const k = Math.min(1, (now - t0) / ms);
    const target = s.scrollHeight - s.clientHeight; // moves while the reply grows
    s.scrollTop = from + (target - from) * ease(k);
    ownScroll = lastTop = s.scrollTop;
    if (k < 1) glide = requestAnimationFrame(step);
    else {
      glide = null;
      touchPause = false;
      scrollToBottom(true);
    }
  };
  glide = requestAnimationFrame(step);
}
function cancelGlide() {
  if (glide) cancelAnimationFrame(glide);
  glide = null;
}

const stopFollowing = () => {
  cancelGlide();
  follow = false;
  updateJump();
};
function updateJump() {
  const b = $("jumpLatest");
  if (b) b.hidden = follow || app.llm.state !== "generating";
}
// After a touch: wait until scrolling stops, then follow only if at the bottom.
function settleSoon() {
  clearTimeout(settleTimer);
  settleTimer = setTimeout(() => {
    touchPause = false;
    // A tap (no scrolling up) changes nothing; after a swipe, follow only at the bottom.
    follow = (touchFollow && !touchMovedUp) || nearBottom(60);
    updateJump();
  }, 180);
}
function watchUserScroll() {
  const onScroll = () => {
    const s = scroller();
    const top = s.scrollTop;
    if (glide) {
      lastTop = top;
      return; // our own glide
    }
    if (Math.abs(top - ownScroll) < 2) {
      ownScroll = -1; // our own scroll
      lastTop = top;
      return;
    }
    if (touchPause) {
      if (top < lastTop - 1) {
        touchMovedUp = true;
        stopFollowing();
      }
      if (settleTimer) settleSoon(); // still gliding after the finger lifted
    } else if (top < lastTop - 1) stopFollowing();
    else if (top > lastTop && nearBottom(8)) {
      follow = true;
      updateJump();
    }
    lastTop = top;
  };
  for (const target of [window, $("messages")]) {
    target.addEventListener("wheel", (e) => e.deltaY < 0 && stopFollowing(), { passive: true });
    target.addEventListener("scroll", onScroll, { passive: true });
  }
  window.addEventListener(
    "touchstart",
    (e) => {
      if (e.target.closest && e.target.closest(".composer, dialog")) return; // typing, buttons
      if (glide) {
        cancelGlide(); // grabbing the page stops the glide where it is
        follow = false;
      }
      if (!touchPause) {
        touchFollow = follow;
        touchMovedUp = false;
      }
      touchPause = true;
      clearTimeout(settleTimer);
      settleTimer = null;
    },
    { passive: true },
  );
  const endTouch = () => touchPause && settleSoon();
  window.addEventListener("touchend", endTouch, { passive: true });
  window.addEventListener("touchcancel", endTouch, { passive: true });
  window.addEventListener("keydown", (e) => ["ArrowUp", "PageUp", "Home"].includes(e.key) && !/^(INPUT|TEXTAREA|SELECT)$/.test(e.target.tagName) && stopFollowing());
  $("jumpLatest").onclick = glideToBottom;
  app.llm.addEventListener("state", updateJump);
}

async function ensureModel() {
  if (!app.gpu || !app.gpu.available) {
    toast("WebGPU is not available in this browser");
    return false;
  }
  const selected = $("modelSelect").value;
  if (app.llm.modelId === selected) return true;
  return loadModel(selected);
}

export async function send(text) {
  text = (text || "").trim();
  if ((!text && !hasPending()) || app.llm.state === "loading" || app.llm.state === "generating") return;
  if (!(await ensureModel())) return;
  $("prompt").value = "";
  autosize();
  const chat = state.chat;
  // Attachments are saved with the chat; the message keeps references.
  const attached = takePending();
  const images = [];
  for (const img of attached.images) images.push(await app.chatImages.save(chat.id, img));
  const docs = [];
  for (const d of attached.docs) docs.push(await app.chatDocs.save(chat.id, d));
  if (!chat.messages.length) chat.title = text ? app.chats.titleFrom(text) : docs.length ? docs[0].name : "Image";
  chat.modelId = app.llm.modelId;
  chat.messages.push({ role: "user", content: text, at: Date.now(), ...(images.length ? { images } : {}), ...(docs.length ? { docs } : {}) });
  if ($("messages").querySelector(".empty-state")) $("messages").replaceChildren();
  $("messages").append(messageEl(chat.messages[chat.messages.length - 1], { chatId: chat.id }));
  scrollToBottom();
  await app.chats.saveChat(chat);
  if (location.hash !== `#/chat/${chat.id}`) history.replaceState(null, "", `#/chat/${chat.id}`);
  $("title").textContent = chat.title;
  app.emit("chats-changed");
  await runAssistant();
}

async function regenerate() {
  const chat = state.chat;
  if (!chat || app.llm.state === "generating" || app.llm.state === "loading") return;
  if (chat.messages[chat.messages.length - 1]?.role === "assistant") chat.messages.pop();
  app.chatSummary.trimSummary(chat);
  if (!(await ensureModel())) return;
  renderMessages();
  await runAssistant();
}

// Edit an earlier user message: the replies after it are replaced by a new one.
async function editAndResend(index, text) {
  const chat = state.chat;
  if (!chat || app.llm.state === "generating" || app.llm.state === "loading") return;
  const m = chat.messages[index];
  text = (text || "").trim();
  if (!m || (!text && !(m.images && m.images.length))) return;
  const removed = chat.messages.slice(index + 1);
  await app.chatImages.removeImages(chat.id, removed.flatMap((x) => x.images || []));
  await app.chatDocs.removeDocs(chat.id, removed.flatMap((x) => x.docs || []));
  chat.messages = chat.messages.slice(0, index + 1);
  m.content = text;
  m.editedAt = Date.now();
  app.chatSummary.trimSummary(chat);
  if (index === 0 && text) chat.title = app.chats.titleFrom(text);
  await app.chats.saveChat(chat);
  app.emit("usage", { event: "message-edited" });
  renderMessages();
  if (!(await ensureModel())) return;
  await runAssistant();
}

// The last reply stopped early (length limit, Stop, page closed): ask for the rest.
async function continueReply() {
  const chat = state.chat;
  const last = chat && chat.messages[chat.messages.length - 1];
  if (!last || last.role !== "assistant" || app.llm.state === "generating" || app.llm.state === "loading") return;
  if (!(await ensureModel())) return;
  app.emit("usage", { event: "reply-continued" });
  await runAssistant({ continueMsg: last });
}

// opts.continueMsg: the unfinished last reply to extend instead of adding a new one.
async function runAssistant({ continueMsg = null } = {}) {
  const chat = state.chat;
  const project = await app.projects.getProject(chat.projectId);
  // Long chats: messages before the summary are replaced by it (chat-summary.js).
  const { start } = app.chatSummary.visibleRange(chat);
  // Images: a vision model sees the newest one; others get "[image]" notes.
  const vision = !!(app.llm.model && app.llm.model.vision);
  const history = await app.chatImages.toModelMessages(chat.id, chat.messages.slice(start), { vision });
  const sum = app.chatSummary.summaryMessage(chat);
  if (sum) history.unshift(sum);
  // Attached documents: the passages that match the conversation (chat-docs.js).
  const docMsg = await app.chatDocs.systemMessage(chat.id, chat.messages, app.llm.contextWindow);
  if (docMsg) history.unshift(docMsg);
  if (project && project.instructions) history.unshift({ role: "system", content: project.instructions });
  if (continueMsg) history.push({ role: "user", content: "Continue exactly where your last reply stopped. Don't repeat anything you already wrote." });
  // The tool-calling steps are text-only, so a message with an image skips them.
  const imageTurn = vision && typeof history[history.length - 1].content !== "string";
  const mode = imageTurn || continueMsg ? "off" : await toolsModeFor(chat);
  const prefix = continueMsg ? continueMsg.content : "";
  const stream = streamingEl(app.llm.model.label);
  if (continueMsg) {
    const els = $("messages").querySelectorAll(".msg");
    if (els.length) els[els.length - 1].remove();
    stream.update(prefix, "Continuing…");
  }
  $("messages").append(stream.el);
  scrollToBottom();
  generatingChatId = chat.id;

  state.live = { tokens: 0, tFirst: null, tps: null };
  let latest = "";
  let frame = null;
  const paint = () => {
    frame = null;
    const lv = state.live;
    stream.update(prefix + latest, lv && lv.tps ? `${fmtNum(lv.tps)} tok/s · ${lv.tokens} tok` : "Prefilling…");
    renderStats();
    scrollToBottom(false);
  };
  const onToken = (text) => {
    latest = text;
    const lv = state.live;
    const now = performance.now();
    lv.tokens++;
    if (lv.tFirst === null) lv.tFirst = now;
    else lv.tps = (lv.tokens - 1) / ((now - lv.tFirst) / 1000);
    if (!frame) frame = requestAnimationFrame(paint);
  };

  const msg = continueMsg || { role: "assistant", content: "", at: Date.now(), model: app.llm.modelId, modelLabel: app.llm.model.label };
  // Save what has arrived every few seconds, so a closed page keeps it (recoverPartialReply).
  let saving = false;
  const saveTimer = setInterval(async () => {
    if (saving || !latest) return;
    saving = true;
    chat.pending = { content: prefix + latest, at: msg.at, model: msg.model, modelLabel: msg.modelLabel };
    if (continueMsg) chat.messages.pop(); // the pending copy replaces it until the reply ends
    try {
      await app.chats.saveChat(chat);
    } catch {
      /* try again next time */
    }
    if (continueMsg) chat.messages.push(continueMsg);
    saving = false;
  }, 3000);
  let dropped = 0;
  try {
    let messages = history;
    if (mode !== "off") {
      stream.update("", "Deciding whether to use tools…");
      const r = await app.tools.runToolLoop(app.llm, history, {
        mode,
        onStep: (s) => {
          stream.setTools(s);
          if (s.status === "running") stream.update("", `Using ${s.tool}…`);
        },
      });
      messages = r.messages;
      if (r.calls.length) msg.tools = r.calls.map((c) => ({ ...c, result: c.result.slice(0, 1200) }));
      if (r.calls.length) app.emit("usage", { event: "tools-used", tools: r.calls.map((c) => c.tool) });
    }
    const res = await app.llm.generate(messages, { onToken, conversationId: chat.id, projectId: chat.projectId });
    const { text, gen } = res;
    dropped = res.droppedMessages || 0;
    const before = continueMsg && continueMsg.stats && continueMsg.stats.completionTokens;
    msg.content = prefix + text;
    delete msg.error;
    msg.stats = {
      promptTokens: gen.promptTokens,
      completionTokens: gen.completionTokens,
      contextTokens: gen.contextTokens,
      contextWindow: gen.contextWindow,
      ttftMs: gen.ttftMs,
      prefillTps: gen.prefillTps,
      decodeTps: gen.decodeTps,
      e2eMs: gen.e2eMs,
      finishReason: gen.finishReason,
      droppedMessages: res.droppedMessages || 0,
    };
    if (before) msg.stats.completionTokens += before;
    if (continueMsg) msg.continued = (msg.continued || 0) + 1;
  } catch (err) {
    msg.content = prefix + latest;
    msg.error = err && err.message ? err.message : String(err);
    if (app.llm.state === "error") showBanner("The GPU device was lost. Load the model again to continue.", true);
  }
  clearInterval(saveTimer);
  while (saving) await new Promise((r) => setTimeout(r, 50));
  if (frame) cancelAnimationFrame(frame);
  state.live = null;
  delete chat.pending;
  if (!continueMsg) chat.messages.push(msg);
  // Messages were dropped to fit the context: summarize them so later turns keep the gist.
  if (dropped && !msg.error && app.llm.state === "ready") {
    stream.update(msg.content, "Summarizing earlier messages…");
    try {
      if (await app.chatSummary.summarize(app.llm, chat, start, dropped)) app.emit("usage", { event: "chat-summarized" });
    } catch (e) {
      console.warn("summary failed", e);
    }
  }
  generatingChatId = null;
  await app.chats.saveChat(chat);
  if (state.chat === chat) renderMessages({ afterReply: true });
  renderStats();
  app.emit("chats-changed");
  // Usage log: label the chat's topic once, after its first reply, when the model is idle.
  if (!chat.topic && !msg.error) {
    setTimeout(async () => {
      try {
        const topic = await app.usage.labelChat(app.llm, chat);
        if (topic) {
          chat.topic = topic; // keep it when the open chat is saved again
          await app.chats.updateChat(chat.id, { topic });
        }
      } catch {
        /* optional */
      }
    }, 1500);
  }
}

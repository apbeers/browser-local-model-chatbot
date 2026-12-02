// The row of live numbers above the chat: decode/prefill speed, time to first
// token, context used, GPU memory, session totals, load time and GPU.
import { app } from "../../core/api.js";
import { state, $ } from "../state.js";
import { h, fmtNum, fmtMs } from "../dom.js";

// short: a shorter label for phones, where five numbers share one row.
function stat(label, valueHtml, sub, cls, short) {
  return h(
    "div",
    { class: "stat" + (cls ? " " + cls : "") },
    h("div", { class: "stat-label", title: label }, short ? [h("span", { class: "l-full" }, label), h("span", { class: "l-short" }, short)] : label),
    h("div", { class: "stat-value", html: valueHtml }),
    sub != null ? h("div", { class: "stat-sub" }, sub) : null,
  );
}

export function renderStats() {
  const strip = $("statsStrip");
  if (!strip) return;
  const llm = app.llm;
  const s = llm.session;
  const gens = s ? s.r.generations : [];
  const sum = s ? s.summary() : null;
  const live = state.live;
  const g = gens[gens.length - 1];
  const tps = live && live.tps ? live.tps : g ? g.decodeTps : null;
  const win = llm.contextWindow || (llm.model ? llm.model.contextWindow : null);
  const used = g ? g.contextTokens : 0;
  const pct = win ? Math.min(100, (used / win) * 100) : 0;
  const load = s && s.r.load.totalMs != null ? s.r.load : null;
  const ctx = stat("Context", `${used || 0}<small> / ${win || "–"}</small>`, null);
  ctx.append(h("div", { class: "ctx-bar" + (pct > 80 ? " warn" : "") }, h("div", { style: `width:${pct}%` })));
  // GPU memory: measured for this tab, plus models loaded in other windows,
  // out of the budget for this device (see core/memory.js).
  const mine = llm.modelId && llm.gpu && llm.gpu.bytes ? llm.gpu.bytes / 1048576 : 0;
  const others = app.memory.loadedElsewhere().reduce((s, p) => s + (p.mb || 0), 0);
  const total = mine + others;
  const budget = app.memory.budgetMB();
  const memPct = Math.min(100, (total / budget) * 100);
  const gb = (mb) => (mb / 1024).toFixed(mb && mb < 1024 ? 2 : 1);
  const mem = stat(
    "Memory GB",
    `${gb(total)}<small> / ${gb(budget)}</small>`,
    others ? `this tab ${Math.round(mine)} MB, other windows ${Math.round(others)} MB` : llm.modelId ? `${Math.round(mine)} MB GPU, ${Math.round(memPct)}% of the limit` : "no model loaded",
  );
  mem.title = `GPU memory in use by models on this device: ${Math.round(total)} MB of the app's ${budget} MB limit for this device`;
  mem.firstChild.replaceChildren(h("span", { class: "l-full" }, "Memory GB"), h("span", { class: "l-short" }, "Memory"));
  mem.append(h("div", { class: "ctx-bar" + (memPct > 85 ? " warn" : "") }, h("div", { style: `width:${memPct}%` })));
  strip.replaceChildren(
    stat(live ? "Decode (live)" : "Decode", `${fmtNum(tps)} <small>tok/s</small>`, sum && sum.decodeTpsMedian ? `median ${fmtNum(sum.decodeTpsMedian)}` : "tokens per second"),
    stat("Prefill", `${fmtNum(g ? g.prefillTps : null, 0)} <small>tok/s</small>`, g && g.promptTokens != null ? `${g.promptTokens} prompt tok` : "prompt processing"),
    stat("First token", fmtMs(g ? g.ttftMs : null), g ? `total ${fmtMs(g.e2eMs)}` : "latency", null, "1st tok"),
    ctx,
    mem,
    stat("Session", `${sum ? sum.generations : 0} <small>replies</small>`, sum ? `${sum.completionTokens} tokens out` : "no model loaded", "wide-only"),
    stat(
      "Load",
      fmtMs(load ? load.totalMs : null),
      load ? (load.cachedBefore > 0.97 ? "from storage" : `downloaded ${app.models.fmtBytes(load.downloadBytes)}`) : llm.state === "loading" ? "loading…" : "–",
      "wide-only",
    ),
    stat("GPU", app.gpu && app.gpu.available ? (app.gpu.shaderF16 ? "f16 ✓" : "f32 only") : "none", app.device.gpuLabel(app.gpu), "wide-only"),
  );
}

app.llm.addEventListener("state", renderStats);
app.llm.addEventListener("generation", renderStats);
app.llm.addEventListener("loaded", renderStats);
// GPU memory reports arrive often while loading and replying: redraw at most every 500 ms.
let memTimer = null;
app.llm.addEventListener("gpu-memory", () => {
  if (memTimer) return;
  memTimer = setTimeout(() => {
    memTimer = null;
    renderStats();
  }, 500);
});

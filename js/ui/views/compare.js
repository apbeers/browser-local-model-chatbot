// Compare page: one prompt, two or three models, answers and speed side by side.
// Models run one after another (phones fit one model at a time); each is loaded,
// answers, and the next one replaces it. Results are ordinary stats records
// with kind "compare", so they also show up in the Stats dashboard.
import { app } from "../../core/api.js";
import { h, toast, fmtNum, fmtMs } from "../dom.js";
import { renderMarkdown } from "../markdown.js";

let running = null; // {stop: true} while a comparison runs
let last = null; // the last comparison, kept while the app is open: {prompt, cols: [...]}

const fitting = () => app.catalog.all.filter((m) => app.modelUsable(m) && app.modelFits(m) && (m.quick || app.isSaved(m)));

function modelSelect(models, value, allowNone) {
  return h(
    "select",
    { class: "select" },
    allowNone ? h("option", { value: "" }, "— none —") : null,
    models.map((m) => h("option", { value: m.id, selected: m.id === value ? true : null }, `${app.isSaved(m) ? "✓ " : ""}${m.label}`)),
  );
}

// One result column: header, live answer, and the numbers.
function column(model) {
  const status = h("span", { class: "note" }, "Waiting");
  const body = h("div", { class: "cmp-answer" });
  const stats = h("dl", { class: "kv cmp-stats" });
  const el = h("div", { class: "card cmp-col" }, h("div", { class: "cmp-head" }, h("strong", null, model.label), status), body, stats);
  return {
    el,
    status: (t) => (status.textContent = t),
    text: (t) => (body.innerHTML = renderMarkdown(t)),
    stats(rows) {
      stats.replaceChildren(...rows.flatMap(([k, v]) => [h("dt", null, k), h("dd", null, v)]));
    },
  };
}

function statRows(r) {
  return [
    ["Load", r.loadMs != null ? fmtMs(r.loadMs) + (r.downloaded ? " (incl. download)" : "") : "–"],
    ["First token", fmtMs(r.gen.ttftMs)],
    ["Decode", r.gen.decodeTps != null ? `${fmtNum(r.gen.decodeTps)} tok/s` : "–"],
    ["Prefill", r.gen.prefillTps != null ? `${fmtNum(r.gen.prefillTps, 0)} tok/s` : "–"],
    ["Output", `${fmtNum(r.gen.completionTokens, 0)} tokens`],
    ["Total", fmtMs(r.gen.e2eMs)],
    ["GPU memory", r.gen.gpuPeakMB ? `${fmtNum(r.gen.gpuPeakMB / 1024, 2)} GB peak` : "–"],
  ];
}

// The winner per row ("fastest decode", ...), shown under the columns.
function summary(results) {
  const ok = results.filter((r) => r.gen);
  if (ok.length < 2) return null;
  const best = (key, low) => ok.reduce((a, b) => ((low ? b.gen[key] < a.gen[key] : b.gen[key] > a.gen[key]) ? b : a));
  const dec = best("decodeTps");
  const ttft = best("ttftMs", true);
  return h("p", { class: "note" }, `Fastest replies: ${dec.model.label} (${fmtNum(dec.gen.decodeTps)} tok/s). Quickest first token: ${ttft.model.label} (${fmtMs(ttft.gen.ttftMs)}). Judge the answers yourself; speed isn't quality.`);
}

export async function render(root) {
  const page = h("div", { class: "page", style: "max-width:1400px" });
  root.replaceChildren(page);
  page.append(
    h("h1", null, "Compare models"),
    h("p", { class: "lede" }, "Ask two or three models the same thing and see their answers and speed side by side. They run one after another, so this works on phones too; each model is downloaded first if needed."),
  );
  if (!app.catalog || !app.gpu || !app.gpu.available) {
    page.append(h("div", { class: "card" }, "Comparing needs WebGPU and the model list."));
    return;
  }
  const models = fitting();
  if (models.length < 2) {
    page.append(h("div", { class: "card" }, "Fewer than two models fit this device's GPU memory. Measure the real limit in Settings → This device."));
    return;
  }
  const saved = models.filter((m) => app.isSaved(m));
  const defaults = [...saved, ...models.filter((m) => !app.isSaved(m))].map((m) => m.id);
  const picks = [modelSelect(models, (last && last.ids[0]) || defaults[0]), modelSelect(models, (last && last.ids[1]) || defaults[1]), modelSelect(models, (last && last.ids[2]) || "", true)];
  const prompt = h("textarea", { class: "input", rows: 3, placeholder: "Ask something…", "aria-label": "Prompt", style: "width:100%;resize:vertical" });
  prompt.value = last ? last.prompt : "Explain why the sky is blue to a ten-year-old, in three sentences.";
  const greedy = h("input", { type: "checkbox", id: "cmp-greedy", checked: true });
  const maxTok = h("select", { class: "select", "aria-label": "Longest answer" }, [128, 256, 512, 1024].map((n) => h("option", { value: n, selected: n === 256 ? true : null }, `${n} tokens max`)));
  const btn = h("button", { class: "btn btn-primary", type: "button" }, "Compare");
  const grid = h("div", { class: "cmp-grid" });
  const foot = h("div");

  btn.onclick = async () => {
    if (running) {
      running.stop = true;
      app.llm.interrupt();
      return;
    }
    const ids = [...new Set(picks.map((s) => s.value).filter(Boolean))];
    const text = prompt.value.trim();
    if (ids.length < 2) return toast("Pick at least two different models.");
    if (!text) return toast("Type a prompt first.");
    if (app.llm.state === "generating" || app.llm.state === "loading") return toast("Wait for the current reply to finish.");
    running = { stop: false };
    btn.textContent = "Stop";
    const chosen = ids.map((id) => app.models.findModel(app.catalog, id));
    const cols = chosen.map(column);
    grid.style.setProperty("--cols", cols.length);
    grid.replaceChildren(...cols.map((c) => c.el));
    foot.replaceChildren();
    app.emit("usage", { event: "compare", models: ids.length });
    const results = [];
    for (let i = 0; i < chosen.length; i++) {
      const m = chosen[i];
      const col = cols[i];
      if (running.stop) {
        col.status("Skipped");
        continue;
      }
      const r = { model: m, gen: null };
      try {
        if (app.llm.modelId !== m.id) {
          col.status(app.isSaved(m) ? "Loading…" : "Downloading…");
          r.downloaded = !app.isSaved(m);
          const t0 = performance.now();
          if (!(await app.loadModel(m.id))) throw new Error("Not loaded");
          r.loadMs = Math.round(performance.now() - t0);
        } else r.loadMs = null;
        col.status("Answering…");
        const res = await app.llm.generate([{ role: "user", content: text }], {
          kind: "compare",
          onToken: (t) => col.text(t),
          request: greedy.checked ? { temperature: 0, top_p: 1, seed: 42, max_tokens: Number(maxTok.value) } : { max_tokens: Number(maxTok.value) },
          meta: { compare: { models: ids } },
        });
        r.gen = res.gen;
        r.text = res.text;
        col.text(res.text);
        col.status(res.gen.finishReason === "length" ? "Done (hit the token limit)" : res.gen.finishReason === "interrupted" ? "Stopped" : "Done");
        col.stats(statRows(r));
      } catch (err) {
        col.status("Failed");
        col.text(`_${(err && err.message) || err}_`);
      }
      results.push(r);
    }
    last = { prompt: text, ids, results };
    foot.replaceChildren(...[summary(results)].filter(Boolean));
    running = null;
    btn.textContent = "Compare";
  };

  page.append(
    h(
      "div",
      { class: "card" },
      h("div", { class: "cmp-picks" }, picks.map((s, i) => h("label", null, h("span", { class: "note" }, `Model ${i + 1}${i === 2 ? " (optional)" : ""}`), s))),
      prompt,
      h("div", { class: "row", style: "margin-top:10px" }, h("label", { class: "row", style: "gap:6px" }, greedy, "Same settings for all (greedy, seed 42)"), maxTok, h("span", { class: "spacer" }), btn),
      h("p", { class: "note", style: "margin-bottom:0" }, `Only models that fit this device's GPU memory (${fmtNum(app.memory.budgetMB() / 1024, 1)} GB) are listed.`),
    ),
    grid,
    foot,
  );
  // Show the last comparison again when coming back to the page.
  if (last && last.results) {
    const cols = last.results.map((r) => {
      const c = column(r.model);
      c.status(r.gen ? "Done" : "Failed");
      if (r.gen) c.stats(statRows(r));
      if (r.text) c.text(r.text);
      return c;
    });
    grid.style.setProperty("--cols", cols.length);
    grid.replaceChildren(...cols.map((c) => c.el));
    foot.replaceChildren(...[summary(last.results)].filter(Boolean));
  }
}

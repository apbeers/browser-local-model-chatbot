// Benchmark page: runs the fixed prompt suite (js/core/benchmark.js) on one
// model and shows the results next to earlier benchmark runs on this device.
import { app } from "../../core/api.js";
import { h, toast, fmtNum, fmtMs, fmtDate } from "../dom.js";

const { median } = app.stats;
let running = null; // AbortController while a run is in progress

function resultsTable(rows, first = "Prompt") {
  const cols = [first, "Prompt tok", "Prefill tok/s", "First token", "Output tok", "Decode tok/s"];
  return h(
    "div",
    { class: "table-wrap" },
    h(
      "table",
      { class: "table" },
      h("thead", null, h("tr", null, cols.map((c, i) => h("th", { class: i ? "num" : null }, c)))),
      h(
        "tbody",
        null,
        rows.map((r) =>
          h(
            "tr",
            null,
            h("td", null, r.label),
            h("td", { class: "num" }, fmtNum(r.promptTokens, 0)),
            h("td", { class: "num" }, fmtNum(r.prefillTps, 0)),
            h("td", { class: "num" }, fmtMs(r.ttftMs)),
            h("td", { class: "num" }, fmtNum(r.completionTokens, 0)),
            h("td", { class: "num" }, fmtNum(r.decodeTps)),
          ),
        ),
      ),
    ),
  );
}

// Median per prompt over a list of benchmark generation records.
function byPrompt(gens) {
  return app.benchmark.PROMPTS.filter((p) => gens.some((x) => x.bench && x.bench.prompt === p.key)).map((p) => {
    const g = gens.filter((x) => x.bench && x.bench.prompt === p.key);
    const pick = (k) => median(g.map((x) => x[k]));
    return { label: `${p.label}${g.length > 1 ? ` (median of ${g.length})` : ""}`, promptTokens: pick("promptTokens"), prefillTps: pick("prefillTps"), ttftMs: pick("ttftMs"), completionTokens: pick("completionTokens"), decodeTps: pick("decodeTps") };
  });
}

async function history(root, modelId) {
  const me = (await app.device.getDeviceIdentity()).id;
  const sessions = (await app.stats.loadAllSessions()).filter((s) => s.deviceId === me && s.model.id === modelId);
  const runs = sessions.flatMap((s) => s.generations.filter((g) => g.kind === "benchmark" && g.bench && g.bench.suite === app.benchmark.SUITE));
  root.replaceChildren(
    ...[
    h("h2", null, "Earlier runs of this model on this device"),
    runs.length ? resultsTable(byPrompt(runs)) : h("p", { class: "muted" }, "None yet."),
    runs.length ? h("p", { class: "note" }, `${runs.length} results since ${fmtDate(Math.min(...runs.map((g) => g.at)))}. All runs from every device are in the Stats dashboard (Type: Benchmarks).`) : null,
    ].filter(Boolean), // replaceChildren would show a null as the text "null"
  );
}

export async function render(root) {
  const page = h("div", { class: "page", style: "max-width:860px" });
  root.replaceChildren(page);
  page.append(
    h("h1", null, "Benchmark"),
    h(
      "p",
      { class: "lede" },
      `Runs fixed prompts with greedy decoding and a fixed seed, so results are comparable across devices: use the same preset on each. A warm-up run comes first and isn't counted.`,
    ),
  );
  if (!app.catalog || !app.gpu || !app.gpu.available) {
    page.append(h("div", { class: "card" }, "Benchmarks need WebGPU and the model list."));
    return;
  }
  const usable = app.catalog.all.filter((m) => app.modelUsable(m) && (app.isSaved(m) || m.quick));
  const allSaved = () => usable.filter((m) => app.isSaved(m) && app.modelFits(m));
  const pick = h(
    "select",
    { class: "select", id: "bench-model" },
    usable.map((m) => h("option", { value: m.id, selected: m.id === app.llm.modelId ? true : null }, `${app.isSaved(m) ? "✓ " : ""}${m.label}${app.modelFits(m) ? "" : " (may not fit)"}`)),
    allSaved().length > 1 ? h("option", { value: "*" }, `Every downloaded model that fits (${allSaved().length})`) : null,
  );
  const reps = h("select", { class: "select", id: "bench-reps", "aria-label": "Preset" }, app.benchmark.PRESETS.map((p) => h("option", { value: p.key, selected: p.key === "standard" ? true : null }, p.label)));
  const presetNote = h("span", { class: "note" });
  const showPreset = () => (presetNote.textContent = app.benchmark.presetByKey(reps.value).about);
  reps.onchange = showPreset;
  showPreset();
  const status = h("p", { class: "note", role: "status" });
  const fill = h("div", { class: "progress-fill" });
  const results = h("div");
  const past = h("div");
  const btn = h("button", { class: "btn btn-primary", type: "button" }, "Run benchmark");
  pick.onchange = () => (pick.value === "*" ? past.replaceChildren() : history(past, pick.value));

  btn.onclick = async () => {
    if (running) {
      running.abort();
      app.llm.interrupt();
      return;
    }
    const ids = pick.value === "*" ? allSaved().map((m) => m.id) : [pick.value];
    running = new AbortController();
    btn.textContent = "Stop";
    results.replaceChildren();
    const perModel = [];
    try {
      for (let i = 0; i < ids.length; i++) {
        const id = ids[i];
        const m = app.models.findModel(app.catalog, id);
        if (running.signal.aborted) break;
        if (app.llm.modelId !== id && !(await app.loadModel(id))) {
          if (ids.length === 1) throw new Error("the model didn't load");
          continue;
        }
        const prefix = ids.length > 1 ? `${m.label} (${i + 1}/${ids.length}): ` : "";
        const gens = await app.benchmark.runBenchmark(app.llm, {
          preset: reps.value,
          signal: running.signal,
          onStep: ({ done, total, label }) => {
            status.textContent = `${prefix}${label}… (${done}/${total})`;
            fill.style.width = `${((i + done / total) / ids.length) * 100}%`;
          },
        });
        perModel.push({ m, gens });
      }
      status.textContent = "Done. Results are saved to your stats.";
      if (perModel.length === 1) {
        results.replaceChildren(h("h2", null, "This run"), resultsTable(byPrompt(perModel[0].gens)));
        history(past, perModel[0].m.id);
      } else {
        // One row per model: medians over every prompt of the run, fastest first.
        const rows = perModel
          .map(({ m, gens }) => ({ label: m.label, promptTokens: median(gens.map((g) => g.promptTokens)), prefillTps: median(gens.map((g) => g.prefillTps)), ttftMs: median(gens.map((g) => g.ttftMs)), completionTokens: median(gens.map((g) => g.completionTokens)), decodeTps: median(gens.map((g) => g.decodeTps)) }))
          .sort((a, b) => (b.decodeTps || 0) - (a.decodeTps || 0));
        results.replaceChildren(h("h2", null, "This run: every downloaded model"), resultsTable(rows, "Model"), h("p", { class: "note" }, "Medians over all prompts of the run, fastest first."));
      }
    } catch (err) {
      status.textContent = "Stopped: " + (err.message || err);
    } finally {
      running = null;
      btn.textContent = "Run benchmark";
    }
  };

  page.append(
    h(
      "div",
      { class: "card" },
      h("div", { class: "row" }, h("label", { for: "bench-model" }, "Model"), pick, h("label", { for: "bench-reps" }, "Preset"), reps, h("span", { class: "spacer" }), btn),
      h("div", { style: "margin-top:6px" }, presetNote),
      h("div", { class: "progress", style: "margin-top:12px" }, fill),
      status,
      h("details", { class: "note" }, h("summary", null, "The prompts"), h("ul", null, app.benchmark.PROMPTS.map((p) => h("li", null, `${p.label} (max ${p.maxTokens} tokens): `, h("em", null, p.messages[0].content.slice(0, 120) + (p.messages[0].content.length > 120 ? "…" : "")))))),
    ),
    results,
    past,
  );
  if (pick.value) history(past, pick.value);
  if (!usable.length) toast("No models your GPU can run");
}

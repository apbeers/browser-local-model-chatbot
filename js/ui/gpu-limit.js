// "GPU memory limit" controls (Settings → This device, and the Stats memory card):
// shows the limit the app plans with, and runs the measurement (core/gpu-probe.js).
import { app } from "../core/api.js";
import { h, modal, toast, confirmDialog } from "./dom.js";
import { deviceSummaryEl } from "./device-summary.js";

const gb = (mb) => (mb / 1024).toFixed(mb < 10240 ? 2 : 1) + " GB";

export function limitSummary() {
  const r = app.gpuProbe.result();
  const budget = app.memory.budgetMB();
  if (!r) return { value: `≈ ${gb(budget)} (estimate)`, sub: "Not measured on this device yet. The estimate is cautious: 2.2 GB on phones and tablets, about 60% of memory on computers." };
  const when = new Date(r.at).toLocaleDateString(undefined, { month: "short", day: "numeric", year: "numeric" });
  return {
    value: `${gb(budget)} of ${gb(r.mb)} measured`,
    sub: `Measured ${when}: the test stopped at ${gb(r.mb)} because ${app.gpuProbe.STOP_REASONS[r.stoppedBy] || r.stoppedBy}. Models may use ${Math.round(app.gpuProbe.usableShare(r) * 100)}% of it; the rest is headroom for the browser and the system.`,
  };
}

/** Runs the measurement with a progress dialog. Resolves to the result, or null if not run. */
// opts.maxMB: upper bound for the test (tests use a small one).
export async function measureGpuLimit(opts = {}) {
  if (!app.gpu || !app.gpu.available) {
    toast("This browser has no WebGPU, so there's nothing to measure.");
    return null;
  }
  const iOS = /iPhone|iPad/.test(navigator.userAgent) || (navigator.maxTouchPoints > 1 && /Mac/.test(navigator.userAgent));
  const ok = opts.confirmed || await confirmDialog(
    "Measure GPU memory?",
    "The test fills the GPU with memory step by step until the browser refuses, then frees it all. It takes from a few seconds to a minute. Every loaded model (in every window) is unloaded first, and the device may lag briefly near the end." +
      (iOS ? " On iPhone and iPad, Safari may close and reload the page when the limit is reached: that's expected, and the result is kept." : "") +
      " Keep this page open until it finishes.",
    "Start the test",
    false,
  );
  if (!ok) return null;

  if (app.llm.modelId) {
    if (app.llm.state === "generating") await app.llm.interrupt();
    await app.llm.unload({ reason: "Unloaded for the GPU memory test." });
  }
  app.memory.unloadAllElsewhere("Unloaded for the GPU memory test in another window.");
  await new Promise((r) => setTimeout(r, 800)); // give other windows a moment to free theirs

  const controller = new AbortController();
  const value = h("div", { class: "stat-value" }, "0 GB");
  const bar = h("progress", { style: "width:100%", max: 100 });
  const note = h("p", { class: "note" }, "Allocating…");
  const stop = h("button", { class: "btn", type: "button", onclick: () => controller.abort() }, "Stop");
  const dlg = modal("Measuring GPU memory", h("div", null, h("div", { class: "stat-label" }, "Allocated so far"), value, bar, note, h("div", { class: "row", style: "justify-content:flex-end;margin-top:12px" }, stop)));
  dlg.addEventListener("cancel", (e) => (e.preventDefault(), controller.abort()));
  bar.removeAttribute("value"); // indeterminate: the limit is what we're finding out
  app.emit("usage", { event: "gpu-probe-start" });
  try {
    const { confirmed, ...probeOpts } = opts;
    const r = await app.gpuProbe.measure({
      ...probeOpts,
      signal: controller.signal,
      onProgress: ({ mb, chunkMB }) => {
        value.textContent = gb(mb);
        note.textContent = chunkMB < 256 ? `Near the limit: smaller ${chunkMB} MB steps…` : "Allocating 256 MB at a time…";
      },
    });
    dlg.close();
    app.emit("usage", { event: "gpu-probe", mb: r.mb, stoppedBy: r.stoppedBy, saved: r.saved });
    if (!r.saved) toast(r.stoppedBy === "cap" ? `Stopped at the test's upper bound (${gb(r.mb)}) without finding the limit. Nothing was changed.` : "Measurement stopped. Nothing was changed.");
    else {
      app.emit("gpu-limit-changed", r);
      modal(
        "GPU memory measured",
        h("div", null, h("p", { style: "margin-top:0" }, `The limit is ${gb(r.mb)}. Models may use up to ${gb(app.memory.budgetMB())}; the rest is headroom for the browser and the system.`), deviceSummaryEl()),
      );
    }
    app.emit("gpu-limit-changed", r);
    return r;
  } catch (err) {
    dlg.close();
    toast("The test couldn't run: " + (err.message || err), 6000);
    return null;
  }
}

/** Settings row: current limit, Measure, and Use the estimate. onChange re-renders. */
export function gpuLimitControls(onChange = () => {}) {
  const box = h("div");
  const draw = () => {
    const s = limitSummary();
    box.replaceChildren(
      h("div", { class: "row", style: "align-items:flex-start" }, h("div", { class: "spacer" }, h("strong", null, "GPU memory limit"), h("div", null, s.value), h("p", { class: "note", style: "margin:4px 0 0" }, s.sub))),
      h(
        "div",
        { class: "row", style: "margin-top:10px" },
        h("button", { class: "btn btn-primary", type: "button", onclick: async () => (await measureGpuLimit()) && (draw(), onChange()) }, app.gpuProbe.result() ? "Measure again" : "Measure"),
        app.gpuProbe.result()
          ? h(
              "button",
              {
                class: "btn",
                type: "button",
                onclick: () => {
                  app.gpuProbe.clearResult();
                  app.emit("gpu-limit-changed", null);
                  draw();
                  onChange();
                },
              },
              "Use the estimate",
            )
          : null,
      ),
    );
  };
  draw();
  return box;
}

/**
 * First run: asks to measure the GPU memory limit before the user starts, so
 * models are picked by the real limit. Asked once per browser (and per Home
 * Screen app, which has its own storage); skipping is remembered.
 */
export async function offerGpuLimitTest() {
  if (!app.gpu || !app.gpu.available || app.gpuProbe.result()) return;
  try {
    if (localStorage.getItem("gpuProbeOffered")) return;
    localStorage.setItem("gpuProbeOffered", String(Date.now()));
  } catch {
    return; // can't remember the answer: don't ask on every visit
  }
  const iOS = /iPhone|iPad/.test(navigator.userAgent) || (navigator.maxTouchPoints > 1 && /Mac/.test(navigator.userAgent));
  const est = gb(app.memory.estimatedBudgetMB());
  const choice = await new Promise((resolve) => {
    const dlg = modal(
      "Find this device's memory limit",
      h(
        "div",
        null,
        h("p", { style: "margin-top:0" }, "Browsers don't say how much GPU memory a site may use, so this quick test finds out: it fills the GPU step by step until the browser refuses, then frees it all. It takes a few seconds to a minute."),
        h("p", null, `With the real limit, the app shows every model this device can run and avoids loading ones that can't. Without it, the app guesses (${est}): models over the guess stay hidden even if they'd run, and if the guess is too high, models may crash with out-of-memory errors.`),
        iOS ? h("p", { class: "note" }, "On iPhone and iPad, Safari may close and reload the page when the limit is reached. That's expected, and the result is kept.") : null,
        h("p", { class: "note" }, "You can run it later in Settings → This device."),
        h(
          "div",
          { class: "row", style: "justify-content:flex-end;margin-top:14px" },
          h("button", { class: "btn", type: "button", onclick: () => (resolve(false), dlg.close()) }, "Skip"),
          h("button", { class: "btn btn-primary", type: "button", onclick: () => (resolve(true), dlg.close()) }, "Run the test"),
        ),
      ),
    );
    dlg.addEventListener("close", () => resolve(false));
  });
  app.emit("usage", { event: choice ? "gpu-probe-offer-accepted" : "gpu-probe-offer-skipped" });
  if (choice) await measureGpuLimit({ confirmed: true });
  else toast("Skipped. Bigger models are hidden, and models may run out of memory. Measure any time in Settings → This device.", 6000);
}

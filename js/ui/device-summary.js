// "What can this device run?": a short summary from the GPU memory limit and
// the speeds recorded on this device. Shown in Settings → This device, on the
// Models page and after the memory test.
import { app } from "../core/api.js";
import { h, fmtNum } from "./dom.js";

const gb = (mb) => fmtNum(mb / 1024, mb < 10240 ? 1 : 0) + " GB";
const general = (m) => !/coder|math|vision/i.test(m.label);

/** Median decode speed per model on this device: Map(modelId -> tok/s). */
async function speedsHere() {
  const out = new Map();
  try {
    const me = (await app.device.getDeviceIdentity()).id;
    const per = new Map();
    for (const s of await app.stats.loadAllSessions()) {
      if (s.deviceId !== me) continue;
      for (const g of s.generations || []) {
        if (!g.decodeTps || (g.completionTokens || 0) < 8 || /warmup|builder/.test(g.kind || "")) continue;
        (per.get(s.model.id) || per.set(s.model.id, []).get(s.model.id)).push(g.decodeTps);
      }
    }
    for (const [id, v] of per) out.set(id, app.stats.median(v));
  } catch {
    /* no stats */
  }
  return out;
}

/** {lines: [string], limitMB, measured} */
export async function deviceSummary() {
  const limit = app.memory.budgetMB();
  const measured = app.memory.budgetMeasured();
  const usable = app.catalog ? app.catalog.all.filter((m) => app.modelUsable(m) && (m.quick || app.isSaved(m))) : [];
  const fits = usable.filter((m) => app.modelFits(m));
  const lines = [];
  if (!app.gpu || !app.gpu.available) return { lines: ["This browser has no WebGPU, so it can't run models."], limitMB: limit, measured };
  if (!fits.length) return { lines: [`No listed model fits in ${gb(limit)} of GPU memory.`], limitMB: limit, measured };
  const byParams = (a, b) => (b.params || 0) - (a.params || 0) || b.vramMB - a.vramMB;
  const biggest = [...fits].sort(byParams)[0];
  lines.push(`Runs models up to about ${fmtNum(biggest.params || 0, 1)}B parameters in ${gb(limit)}${measured ? "" : " (estimated)"}: ${fits.length} of ${usable.length} listed models fit.`);
  const best = [...fits.filter(general)].sort(byParams)[0];
  if (best) lines.push(`Best quality that fits: ${best.label} (needs ~${gb(app.memory.estimateMB(best))}).`);
  const speeds = await speedsHere();
  const measuredFits = fits.filter((m) => speeds.has(m.id));
  if (measuredFits.length) {
    const fastest = measuredFits.reduce((a, b) => (speeds.get(b.id) > speeds.get(a.id) ? b : a));
    lines.push(`Fastest here: ${fastest.label} at ${fmtNum(speeds.get(fastest.id))} tok/s.`);
    // Everyday pick: the biggest general model that still writes faster than you read (~12 tok/s).
    const quick = measuredFits.filter((m) => general(m) && speeds.get(m.id) >= 12).sort(byParams)[0];
    if (quick && quick !== fastest) lines.push(`Good everyday pick: ${quick.label} (${fmtNum(speeds.get(quick.id))} tok/s, faster than reading speed).`);
  } else lines.push("Speeds appear here after you've used a few models (or run Benchmark).");
  const tooBig = usable.length - fits.length;
  if (tooBig) lines.push(`${tooBig} bigger model${tooBig === 1 ? " is" : "s are"} hidden from the chat's model menu.`);
  return { lines, limitMB: limit, measured };
}

/** A card-ready element with the summary (fills in asynchronously). */
export function deviceSummaryEl() {
  const list = h("ul", { class: "device-summary" }, h("li", { class: "note" }, "Working it out…"));
  const el = h("div", null, h("strong", null, "What this device can run"), list);
  deviceSummary().then(({ lines, measured }) => {
    list.replaceChildren(...lines.map((l) => h("li", null, l)));
    if (!measured && app.gpu && app.gpu.available) list.append(h("li", { class: "note" }, "Based on an estimate. Measure the real limit for an accurate answer."));
  });
  return el;
}

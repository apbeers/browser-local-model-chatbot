// Measures how much GPU memory this browser really lets the app use, by filling
// the GPU with buffers until it refuses, then frees everything.
//
// Browsers don't report free GPU memory, so without this the app guesses
// (memory.js: 2.2 GB on phones, ~60% of RAM on computers). The result is kept in
// localStorage (per browser and per Home Screen app) and memory.budgetMB() uses
// 90% of it.
//
// How a step works: create a buffer (256 MB, smaller near the end), clear it on
// the GPU so the memory is really committed, wait for the GPU, check the
// out-of-memory error scope. It stops at the first of:
//   out-of-memory   the browser refused the allocation (the normal end)
//   device-lost     the GPU process dropped the device
//   slowdown        a step took far longer than the others (the system started
//                   swapping: memory past this point isn't usable in practice)
//   cap             reached maxMB
//   cancelled       the user stopped it or hid the page
//   page-crash      iOS can kill the page instead of returning an error. Progress
//                   is saved after every step while a Web Lock is held; on the next
//                   load, a saved run with no lock holder means the page died, and
//                   the last step that worked is taken as the limit.

const RESULT_KEY = "gpuMemProbe";
const RUN_KEY = "gpuMemProbeRun";
const LOCK = "gpu-mem-probe";
const MB = 1048576;

function lsGet(k) {
  try {
    return JSON.parse(localStorage.getItem(k) || "null");
  } catch {
    return null;
  }
}
function lsSet(k, v) {
  try {
    if (v == null) localStorage.removeItem(k);
    else localStorage.setItem(k, JSON.stringify(v));
  } catch {
    /* private mode */
  }
}

/** The saved measurement: {mb, at, stoppedBy, steps, ua} or null. */
export const result = () => lsGet(RESULT_KEY);
export const clearResult = () => lsSet(RESULT_KEY, null);

/** Share of the measured limit the app plans to use (the rest is headroom for the browser and the OS). */
export function usableShare(r = result()) {
  return r && r.stoppedBy === "page-crash" ? 0.8 : 0.9;
}

/** The limit to plan with, in MB, or null when not measured. */
export function usableMB(r = result()) {
  return r && r.mb ? Math.round(r.mb * usableShare(r)) : null;
}

function save(r) {
  lsSet(RESULT_KEY, { ...r, at: Date.now(), ua: navigator.userAgent });
}

/**
 * Called once at startup: if a measurement was running when the page died
 * (no lock holder), keep what it reached. Resolves to that result or null.
 */
export async function recoverCrashedRun() {
  const run = lsGet(RUN_KEY);
  if (!run) return null;
  if (navigator.locks && navigator.locks.query) {
    const q = await navigator.locks.query();
    if ((q.held || []).some((l) => l.name === LOCK)) return null; // still running in another window
  } else if (Date.now() - (run.beat || 0) < 20000) return null;
  lsSet(RUN_KEY, null);
  if (!run.reachedMB) return null;
  const r = { mb: run.reachedMB, stoppedBy: "page-crash", steps: run.steps || 0 };
  save(r);
  return result();
}

/**
 * Runs the measurement. Unload models first (the caller does): memory they hold
 * isn't counted. onProgress({mb, step, chunkMB}). Resolves to the saved result.
 */
export async function measure({ onProgress = () => {}, signal, maxMB = 49152 } = {}) {
  if (!navigator.gpu) throw new Error("This browser has no WebGPU.");
  const run = () => measureNow({ onProgress, signal, maxMB });
  return navigator.locks ? navigator.locks.request(LOCK, run) : run();
}

async function measureNow({ onProgress, signal, maxMB }) {
  const adapter = await navigator.gpu.requestAdapter();
  if (!adapter) throw new Error("No WebGPU adapter.");
  const maxBuffer = adapter.limits.maxBufferSize;
  const device = await adapter.requestDevice({ requiredLimits: { maxBufferSize: maxBuffer } });
  let lost = false;
  device.lost.then(() => (lost = true));
  const buffers = [];
  let total = 0;
  let chunk = Math.min(256 * MB, Math.floor(maxBuffer / 4) * 4);
  const minChunk = 16 * MB;
  const times = [];
  let stoppedBy = "cap";
  const beat = (steps) => lsSet(RUN_KEY, { reachedMB: Math.round(total / MB), steps, beat: Date.now() });
  const hidden = () => document.visibilityState === "hidden";
  beat(0);
  try {
    for (let step = 1; total / MB < maxMB; step++) {
      if ((signal && signal.aborted) || hidden()) {
        stoppedBy = "cancelled";
        break;
      }
      const t0 = performance.now();
      device.pushErrorScope("out-of-memory");
      device.pushErrorScope("validation");
      let buf = null;
      try {
        buf = device.createBuffer({ size: chunk, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST });
        const enc = device.createCommandEncoder();
        enc.clearBuffer(buf); // commit the memory for real
        device.queue.submit([enc.finish()]);
      } catch {
        /* reported through the error scopes */
      }
      const invalid = await device.popErrorScope();
      const oom = await device.popErrorScope();
      await Promise.race([device.queue.onSubmittedWorkDone(), new Promise((r) => setTimeout(r, 15000))]);
      const ms = performance.now() - t0;
      if (lost) {
        stoppedBy = "device-lost";
        break;
      }
      if (oom || invalid || !buf) {
        if (buf) buf.destroy();
        if (chunk > minChunk) {
          chunk = Math.max(minChunk, chunk / 2); // get closer to the edge in smaller steps
          continue;
        }
        stoppedBy = "out-of-memory";
        break;
      }
      // Swapping: memory past here exists on paper but makes everything crawl.
      const per = ms / (chunk / MB);
      const median = times.length >= 4 ? [...times].sort((a, b) => a - b)[Math.floor(times.length / 2)] : null;
      if (median && per > median * 8 && ms > 1500) {
        buf.destroy();
        stoppedBy = "slowdown";
        break;
      }
      times.push(per);
      buffers.push(buf);
      total += chunk;
      beat(step);
      onProgress({ mb: Math.round(total / MB), step, chunkMB: chunk / MB });
      await new Promise((r) => setTimeout(r, 0)); // let the page update
    }
  } finally {
    for (const b of buffers) b.destroy();
    try {
      device.destroy();
    } catch {
      /* already lost */
    }
    lsSet(RUN_KEY, null);
  }
  const r = { mb: Math.round(total / MB), stoppedBy, steps: buffers.length, maxBufferMB: Math.round(maxBuffer / MB) };
  // Stopped by the user, or by the upper bound (the real limit is higher): keep the previous result.
  if (r.mb > 0 && stoppedBy !== "cancelled" && stoppedBy !== "cap") {
    save(r);
    return { ...result(), saved: true };
  }
  return { ...r, saved: false };
}

export const STOP_REASONS = {
  "out-of-memory": "the GPU refused more memory",
  "device-lost": "the GPU dropped the test",
  slowdown: "the system started slowing down (swapping)",
  "page-crash": "the browser closed the page (common on iPhone and iPad)",
};

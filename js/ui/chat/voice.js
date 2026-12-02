// Voice: dictate a message (microphone button) and read replies aloud (speaker
// button on each reply). Both use the browser's built-in speech features; no
// model is downloaded.
//
// Privacy: reading aloud uses voices installed on the device (localService) when
// there are any. Dictation runs on the device where the browser supports it
// (Chrome's on-device speech recognition); otherwise the browser sends the audio
// to its speech service (Google for Chrome, Apple for Safari), so the first use
// asks first.
import { $, lsGet, lsSet } from "../state.js";
import { toast, confirmDialog } from "../dom.js";

const SR = typeof window !== "undefined" ? window.SpeechRecognition || window.webkitSpeechRecognition : null;
export const canDictate = () => !!SR;
export const canSpeak = () => typeof speechSynthesis !== "undefined";

const lang = () => navigator.language || "en-US";
let rec = null;

// "local" when this browser can recognize speech on the device, else "service".
async function dictationMode() {
  try {
    if (SR && SR.available) {
      const a = await SR.available({ langs: [lang()], processLocally: true });
      if (a === "available") return "local";
      if (a === "downloadable" && SR.install && (await SR.install({ langs: [lang()], processLocally: true }))) return "local";
    }
  } catch {
    /* older API */
  }
  return "service";
}

async function startDictation() {
  const mode = await dictationMode();
  if (mode === "service" && lsGet("dictationOk") !== "1") {
    const ok = await confirmDialog(
      "Dictation uses your browser's speech service",
      "This browser can't recognize speech on the device, so while you dictate it sends the audio to its own speech service (Google for Chrome and Edge, Apple for Safari). Your messages and the model still stay on this device. Use dictation anyway?",
      "Use dictation",
      false,
    );
    if (!ok) return;
    lsSet("dictationOk", "1");
  }
  const prompt = $("prompt");
  const base = prompt.value ? prompt.value.replace(/\s*$/, " ") : "";
  rec = new SR();
  rec.lang = lang();
  rec.interimResults = true;
  rec.continuous = true;
  if (mode === "local") rec.processLocally = true;
  rec.onresult = (e) => {
    let text = "";
    for (let i = 0; i < e.results.length; i++) text += e.results[i][0].transcript;
    prompt.value = base + text;
    prompt.dispatchEvent(new Event("input"));
  };
  rec.onerror = (e) => {
    if (e.error === "not-allowed" || e.error === "service-not-allowed") toast("Microphone access was blocked. Allow it in the browser's site settings.", 5000);
    else if (e.error !== "aborted" && e.error !== "no-speech") toast("Dictation stopped: " + e.error);
  };
  rec.onend = () => {
    rec = null;
    setMicState(false);
    prompt.focus();
  };
  rec.start();
  setMicState(true);
}

function setMicState(on) {
  const b = $("micBtn");
  b.classList.toggle("recording", on);
  b.setAttribute("aria-pressed", String(on));
  b.setAttribute("aria-label", on ? "Stop dictation" : "Dictate a message");
  b.title = on ? "Stop dictation" : "Dictate a message";
}

export function initVoice() {
  const b = $("micBtn");
  b.hidden = !canDictate();
  b.onclick = () => (rec ? rec.stop() : startDictation().catch((e) => toast("Dictation isn't available: " + (e.message || e))));
  // Sending stops dictation.
  $("composer").addEventListener("submit", () => rec && rec.stop());
}

// ---------- read aloud ----------
let speaking = null; // the button whose reply is being read

// Markdown -> plain sentences: no code blocks, links read as their text.
function plain(md) {
  return md
    .replace(/<think>[\s\S]*?<\/think>/g, "")
    .replace(/```[\s\S]*?```/g, " (code block) ")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/!\[[^\]]*\]\([^)]*\)/g, "")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/^#{1,6}\s+/gm, "")
    .replace(/[*_~>|]/g, "")
    .replace(/^\s*[-+]\s+/gm, "")
    .replace(/\s+/g, " ")
    .trim();
}

function pickVoice() {
  const voices = speechSynthesis.getVoices();
  const l = lang().toLowerCase();
  const short = l.split("-")[0];
  const match = (v) => v.lang && v.lang.toLowerCase().replace("_", "-");
  return (
    voices.find((v) => v.localService && match(v) === l) ||
    voices.find((v) => v.localService && match(v).startsWith(short)) ||
    voices.find((v) => v.localService) ||
    null // no voice on the device: let the browser choose
  );
}

/** Reads text aloud; calling again with the same button stops. */
export function speak(text, button) {
  if (!canSpeak()) return toast("This browser can't read text aloud.");
  const same = speaking === button;
  speechSynthesis.cancel();
  if (speaking) speaking.classList.remove("speaking");
  speaking = null;
  if (same) return;
  const u = new SpeechSynthesisUtterance(plain(text));
  const v = pickVoice();
  if (v) u.voice = v;
  u.lang = (v && v.lang) || lang();
  u.onend = u.onerror = () => {
    if (speaking === button) {
      button.classList.remove("speaking");
      speaking = null;
    }
  };
  speaking = button;
  button.classList.add("speaking");
  speechSynthesis.speak(u);
}

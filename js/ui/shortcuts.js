// Keyboard shortcuts (computers). Listed in Settings → Keyboard shortcuts.
import { app } from "../core/api.js";
import { $ } from "./state.js";
import { toast } from "./dom.js";

const mac = /Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent);
const mod = mac ? "⌘" : "Ctrl";

export const SHORTCUTS = [
  [`${mod} Shift O`, "New chat"],
  ["/", "Type a message (focus the message box)"],
  ["Esc", "Stop the reply that's being written"],
  [`${mod} Shift Y`, "Copy the last reply"],
  [`${mod} Shift K`, "Search chats"],
  [`${mod} Enter`, "Save an edited message and resend it"],
  ["?", "Show these shortcuts"],
];

const typing = (el) => el && (el.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(el.tagName));

export function initShortcuts() {
  document.addEventListener("keydown", (e) => {
    const cmd = mac ? e.metaKey : e.ctrlKey;
    const k = e.key.toLowerCase();
    if (cmd && e.shiftKey && k === "o") {
      e.preventDefault();
      location.hash = "#/chat";
      $("newChat").click();
      setTimeout(() => $("prompt").focus(), 50);
      return;
    }
    if (cmd && e.shiftKey && k === "k") {
      e.preventDefault();
      if (matchMedia("(max-width: 820px)").matches) $("openSidebar").click();
      $("search").focus();
      return;
    }
    if (cmd && e.shiftKey && k === "y") {
      const last = [...document.querySelectorAll(".messages .msg-assistant .bubble")].pop();
      if (!last || typing(document.activeElement)) return;
      e.preventDefault();
      navigator.clipboard.writeText(last.innerText).then(() => toast("Copied the last reply"), () => toast("Copy failed"));
      return;
    }
    if (e.key === "Escape" && app.llm.state === "generating" && !document.querySelector("dialog[open]")) {
      e.preventDefault();
      app.llm.interrupt();
      return;
    }
    if (typing(document.activeElement) || cmd || e.altKey) return;
    if (e.key === "/" && !$("views").chat.hidden) {
      e.preventDefault();
      $("prompt").focus();
    } else if (e.key === "?") {
      e.preventDefault();
      location.hash = "#/settings";
      setTimeout(() => document.getElementById("shortcuts")?.scrollIntoView({ block: "start" }), 300);
    }
  });
}

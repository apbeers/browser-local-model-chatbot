// Settings → Back up and restore: save everything you made to one file, and
// load such a file on this or another device (core/backup.js).
import { app } from "../core/api.js";
import { h, toast, confirmDialog } from "./dom.js";

const fmt = (n) => app.models.fmtBytes(n);

export function backupControls() {
  const status = h("p", { class: "note", role: "status", style: "margin-bottom:0" });
  const file = h("input", { type: "file", accept: ".llmbackup,.json,.gz,application/gzip,application/json", hidden: true });

  const save = async (e) => {
    const btn = e.currentTarget;
    btn.disabled = true;
    try {
      const id = await app.device.getDeviceIdentity();
      const r = await app.backup.create({ appVersion: app.appVersion, deviceName: id.label, onProgress: ({ files, bytes }) => (status.textContent = `Collecting… ${files} files, ${fmt(bytes)}`) });
      const url = URL.createObjectURL(r.blob);
      h("a", { href: url, download: r.name }).click();
      setTimeout(() => URL.revokeObjectURL(url), 60000);
      status.textContent = `Saved ${r.name}: ${r.files} files (${fmt(r.bytes)}, ${fmt(r.blob.size)} compressed).`;
      app.emit("usage", { event: "backup-created", files: r.files });
    } catch (err) {
      status.textContent = "Backup failed: " + (err.message || err);
    }
    btn.disabled = false;
  };

  file.onchange = async () => {
    const f = file.files[0];
    file.value = "";
    if (!f) return;
    try {
      const { doc, summary: s } = await app.backup.inspect(f);
      const when = new Date(s.createdAt).toLocaleString();
      const ok = await confirmDialog(
        "Restore this backup?",
        `From ${s.device || "another device"}, ${when}: ${s.chats} chat${s.chats === 1 ? "" : "s"}, ${s.apps} Studio app${s.apps === 1 ? "" : "s"}, ${s.files} files (${fmt(s.bytes)}). They're added to this device; items that exist in both are replaced by the backup's newer copy. Nothing else is deleted. The app reloads afterwards.`,
        "Restore",
        false,
      );
      if (!ok) return;
      await app.backup.restore(doc, { onProgress: ({ done, total }) => (status.textContent = `Restoring… ${done}/${total}`) });
      app.emit("usage", { event: "backup-restored", files: s.files });
      toast("Restored. Reloading…");
      setTimeout(() => location.reload(), 600);
    } catch (err) {
      status.textContent = err.message || String(err);
    }
  };

  return h(
    "div",
    null,
    h("p", { class: "note", style: "margin-top:0" }, "One file with everything you made here: chats (with their images and documents), projects, stats, Studio apps and their data, custom UIs, themes and settings. Downloaded models aren't included; they download again when used. Use it to move to a new device or keep a copy."),
    h("div", { class: "row" }, h("button", { class: "btn btn-primary", type: "button", onclick: save }, "Save a backup"), h("button", { class: "btn", type: "button", onclick: () => file.click() }, "Restore from a file…"), file),
    status,
  );
}

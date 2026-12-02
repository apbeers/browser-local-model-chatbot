// Keeps long chats going: when a conversation no longer fits the model's
// context window, the engine drops the oldest messages to answer (engine.js).
// Afterwards this summarizes what was dropped, and later turns send
//   [summary as a system message] + the messages after it
// instead of silently losing the start of the chat.
//
// Stored on the chat: chat.summary = {text, upTo, at} where upTo is the index of
// the first message NOT covered by the summary.

const MAX_INPUT_CHARS = 6000; // what's given to the model to summarize (fits a 4k context)

/** The chat messages to send: those after the summary (all of them when there's none). */
export function visibleRange(chat) {
  const s = chat.summary;
  const upTo = s && s.upTo > 0 && s.upTo < chat.messages.length ? s.upTo : 0;
  return { start: upTo, summary: upTo ? s.text : null };
}

/** The system message that carries the summary, or null. */
export function summaryMessage(chat) {
  const { summary } = visibleRange(chat);
  return summary ? { role: "system", content: `Summary of the earlier part of this conversation (older messages are not shown):\n${summary}` } : null;
}

const asText = (m) => `${m.role === "user" ? "User" : "Assistant"}: ${m.images && m.images.length ? "[image] " : ""}${m.content || ""}`;

/**
 * Summarizes messages [start, start + count) together with the previous summary,
 * and stores it on the chat. llm: a loaded engine. Returns the new summary or null.
 */
export async function summarize(llm, chat, start, count) {
  if (!count) return null;
  const upTo = Math.min(chat.messages.length - 1, start + count);
  const prev = start > 0 && chat.summary ? `Earlier summary: ${chat.summary.text}\n\n` : "";
  let body = chat.messages.slice(start, upTo).map(asText).join("\n\n");
  if (body.length > MAX_INPUT_CHARS) body = "…" + body.slice(-MAX_INPUT_CHARS);
  const { text } = await llm.generate(
    [
      { role: "system", content: "You summarize conversations. Write at most 120 words. Keep names, numbers, facts, decisions, the user's goals and any open questions. No preamble." },
      { role: "user", content: `${prev}Conversation:\n${body}\n\nSummary:` },
    ],
    { maxTokens: 220, kind: "summary", conversationId: chat.id, projectId: chat.projectId, request: { temperature: 0.2 } },
  );
  const clean = (text || "").trim();
  if (!clean) return null;
  chat.summary = { text: clean, upTo, at: Date.now() };
  return chat.summary;
}

/** After the chat was cut back to `length` messages (edit, regenerate): drop a summary that reaches past it. */
export function trimSummary(chat) {
  if (chat.summary && chat.summary.upTo >= chat.messages.length) delete chat.summary;
}

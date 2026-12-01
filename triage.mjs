import { classify } from "./mock-ai.mjs";
import { hasText } from "./text.mjs";

const TOPICS = ["delivery", "pricing", "other"];

// Ответ собирается из двух проверенных полей: остальное, что прислала модель, дальше не уходит.
function parseReply(raw) {
  if (typeof raw !== "string") throw new Error("Reply is not a string");
  const reply = JSON.parse(raw);
  if (reply === null || typeof reply !== "object" || Array.isArray(reply)) {
    throw new Error("Reply is not an object");
  }
  const { topic, draft } = reply;
  if (!TOPICS.includes(topic)) throw new Error("Unknown topic");
  if (!hasText(draft)) throw new Error("Empty draft");
  return { status: "ready", topic, draft };
}

export async function triage(text, { classifyFn = classify, timeoutMs = 300 } = {}) {
  const controller = new AbortController();
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => {
      reject(new Error("AI timeout"));
      controller.abort();
    }, timeoutMs);
  });

  try {
    // Сигнал лишь просит провайдера остановиться; предел ожидания держит гонка с таймером.
    const raw = await Promise.race([classifyFn(text, { signal: controller.signal }), timeout]);
    return parseReply(raw);
  } catch {
    return { status: "manual_review", topic: null, draft: null };
  } finally {
    clearTimeout(timer);
  }
}

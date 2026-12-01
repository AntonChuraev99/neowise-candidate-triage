import assert from "node:assert/strict";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { triage } from "../triage.mjs";

const MANUAL_REVIEW = { status: "manual_review", topic: null, draft: null };
const VALID_REPLY = JSON.stringify({ topic: "other", draft: "Черновик" });
const replyWith = (value) => ({ classifyFn: async () => JSON.stringify(value) });

for (const [text, topic] of [
  ["Когда будет доставка?", "delivery"],
  ["Какая цена?", "pricing"],
  ["Как с вами связаться?", "other"],
]) {
  test(`имитатор: «${text}» → ready, ${topic}`, async () => {
    assert.deepEqual(await triage(text), {
      status: "ready",
      topic,
      draft: "Спасибо за обращение. Уточним детали заявки.",
    });
  });
}

for (const label of ["[timeout]", "[error]", "[bad-json]", "[bad-topic]", "[empty-draft]"]) {
  test(`имитатор: ${label} → manual_review`, async () => {
    assert.deepEqual(await triage(`Заявка ${label}`), MANUAL_REVIEW);
  });
}

test("провайдер игнорирует сигнал: ожидание ограничено, поздний ответ отброшен", async () => {
  const startedAt = performance.now();
  const result = await triage("Заявка", { classifyFn: () => delay(1_500, VALID_REPLY) });
  const elapsed = performance.now() - startedAt;

  assert.deepEqual(result, MANUAL_REVIEW);
  assert.ok(elapsed >= 290 && elapsed < 550, `заняло ${elapsed} мс`);
});

test("ответ через 150 мс укладывается в лимит", async () => {
  const result = await triage("Заявка", { classifyFn: () => delay(150, VALID_REPLY) });
  assert.deepEqual(result, { status: "ready", topic: "other", draft: "Черновик" });
});

test("по таймауту сигнал провайдера отменяется", async () => {
  let signal;
  let abortedAtStart;
  await triage("Заявка", {
    timeoutMs: 20,
    classifyFn: (text, options) => {
      signal = options.signal;
      abortedAtStart = signal.aborted;
      return delay(60, VALID_REPLY);
    },
  });
  assert.equal(abortedAtStart, false);
  assert.equal(signal.aborted, true);
});

test("поздняя ошибка провайдера не даёт unhandledRejection", async (t) => {
  const unhandled = [];
  const onUnhandled = (error) => unhandled.push(error);
  process.on("unhandledRejection", onUnhandled);
  t.after(() => process.off("unhandledRejection", onUnhandled));

  const result = await triage("Заявка", {
    timeoutMs: 20,
    classifyFn: async () => {
      await delay(60);
      throw new Error("late");
    },
  });
  await delay(100);

  assert.deepEqual(result, MANUAL_REVIEW);
  assert.deepEqual(unhandled, []);
});

test("синхронный throw провайдера → manual_review", async () => {
  const classifyFn = () => {
    throw new Error("sync");
  };
  assert.deepEqual(await triage("Заявка", { classifyFn }), MANUAL_REVIEW);
});

for (const [name, value] of [
  ["null", null],
  ["массив", [{ topic: "other", draft: "Черновик" }]],
  ["строка", "other"],
  ["нет topic", { draft: "Черновик" }],
  ["topic — массив", { topic: ["other"], draft: "Черновик" }],
  ["topic из прототипа", { topic: "constructor", draft: "Черновик" }],
  ["нет draft", { topic: "other" }],
  ["draft — число", { topic: "other", draft: 1 }],
  ["draft из невидимых символов", { topic: "other", draft: " \u200B\u2060\u00AD\u0000\n" }],
]) {
  test(`JSON модели: ${name} → manual_review`, async () => {
    assert.deepEqual(await triage("Заявка", replyWith(value)), MANUAL_REVIEW);
  });
}

for (const [name, raw] of [
  ["undefined", undefined],
  ["готовый объект", { topic: "other", draft: "Черновик" }],
  ["массив со строкой JSON", [VALID_REPLY]],
]) {
  test(`модель вернула не строку: ${name} → manual_review`, async () => {
    assert.deepEqual(await triage("Заявка", { classifyFn: async () => raw }), MANUAL_REVIEW);
  });
}

test("модель не может подменить status и добавить поля; draft отдаётся без изменений", async () => {
  const value = { status: "sent", topic: "pricing", draft: "  Черновик\n", extra: true };
  assert.deepEqual(await triage("Заявка", replyWith(value)), {
    status: "ready",
    topic: "pricing",
    draft: "  Черновик\n",
  });
});

test("черновик с эмодзи и невидимыми символами внутри отдаётся без изменений", async () => {
  const draft = "\u200BСпасибо 👨‍👩‍👧 ❤️\u00AD ";
  assert.deepEqual(await triage("Заявка", replyWith({ topic: "other", draft })), {
    status: "ready",
    topic: "other",
    draft,
  });
});

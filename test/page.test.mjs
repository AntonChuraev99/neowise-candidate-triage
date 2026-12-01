import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { setImmediate as tick } from "node:timers/promises";
import vm from "node:vm";

const html = await readFile(new URL("../index.html", import.meta.url), "utf8");
const [, script] = html.match(/<script type="module">([\s\S]*?)<\/script>/);

const READY = { status: "ready", topic: "delivery", draft: "Черновик <b>1</b>" };
const READY_2 = { status: "ready", topic: "pricing", draft: "Черновик 2" };
const MANUAL_REVIEW = { status: "manual_review", topic: null, draft: null };
const MANUAL_MESSAGE =
  "Автоматический разбор не удался. Прочитайте заявку и ответьте клиенту вручную.";

function createElements() {
  const elements = { form: { addEventListener: (type, listener) => { elements.form[type] = listener; } } };
  for (const [tag, id] of html.matchAll(/<\w+[^>]* id="(\w+)"[^>]*>/g)) {
    elements[`#${id}`] = { textContent: "", value: "", dataset: {}, hidden: / hidden\b/.test(tag) };
  }
  elements.form.reset = () => { elements["#message"].value = ""; };
  return elements;
}

function openPage() {
  const elements = createElements();
  const requests = [];
  // Заглушка намеренно не слушает signal: проверяется защита самой страницы.
  const fetch = (url, options) =>
    new Promise((resolve, reject) => requests.push({ url, options, resolve, reject }));
  const document = { querySelector: (selector) => elements[selector] };

  vm.runInNewContext(`"use strict";${script}`, { document, fetch, AbortController });

  return {
    submit(text) {
      elements["#message"].value = text;
      elements.form.submit({ preventDefault() {} });
      return requests.at(-1);
    },
    async answer(request, status, body) {
      request.resolve({ status, json: async () => body });
      await tick();
    },
    async fail(request) {
      request.reject(new TypeError("Failed to fetch"));
      await tick();
    },
    screen: () => ({
      message: elements["#message"].value,
      status: elements["#status"].textContent,
      kind: elements["#status"].dataset.kind,
      hidden: elements["#ready"].hidden,
      topic: elements["#topic"].textContent,
      draft: elements["#draft"].textContent,
    }),
  };
}

async function openPageWithDraft() {
  const page = openPage();
  await page.answer(page.submit("Первая заявка"), 200, READY);
  assert.equal(page.screen().draft, READY.draft);
  return page;
}

function assertNoDraft(page) {
  const { hidden, topic, draft } = page.screen();
  assert.deepEqual({ hidden, topic, draft }, { hidden: true, topic: "", draft: "" });
}

test("до отправки блок результата скрыт, #status объявляется скринридером", () => {
  assertNoDraft(openPage());
  assert.match(html, /<[^>]*id="status"[^>]*aria-live="polite"/);
});

for (const [topic, label] of [["delivery", "Доставка"], ["pricing", "Цена"], ["other", "Другое"]]) {
  test(`ready: тема «${label}» и черновик на экране`, async () => {
    const page = openPage();
    const request = page.submit("Заявка");
    assert.equal(request.url, "/api/triage");
    assert.deepEqual(JSON.parse(request.options.body), { text: "Заявка" });

    await page.answer(request, 200, { ...READY, topic });

    const screen = page.screen();
    assert.equal(screen.hidden, false);
    assert.equal(screen.topic, label);
    assert.equal(screen.draft, READY.draft);
    assert.equal(screen.kind, "ready");
    assert.equal(screen.message, "Заявка");
  });
}

test("новая отправка сразу убирает прошлый результат", async () => {
  const page = await openPageWithDraft();
  page.submit("Вторая заявка");
  assertNoDraft(page);
  assert.equal(page.screen().status, "Разбираем заявку…");
});

test("успех, затем manual_review: черновик и тема очищены, заявка сохранена", async () => {
  const page = await openPageWithDraft();
  await page.answer(page.submit("Вторая заявка"), 200, MANUAL_REVIEW);
  assertNoDraft(page);
  assert.equal(page.screen().status, MANUAL_MESSAGE);
  assert.equal(page.screen().kind, "problem");
  assert.equal(page.screen().message, "Вторая заявка");
});

test("успех, затем сеть упала: черновика нет, причина названа", async () => {
  const page = await openPageWithDraft();
  await page.fail(page.submit("Вторая заявка"));
  assertNoDraft(page);
  assert.match(page.screen().status, /сервис недоступен.*вручную/);
  assert.equal(page.screen().message, "Вторая заявка");
});

test("успех, затем 400: просим ввести текст", async () => {
  const page = await openPageWithDraft();
  await page.answer(page.submit(""), 400, { status: "invalid_input" });
  assertNoDraft(page);
  assert.equal(page.screen().status, "Введите текст заявки.");
});

for (const [name, status, body] of [
  ["500", 500, { status: "server_error" }],
  ["500 с телом ready", 500, READY],
  ["тело null", 200, null],
  ["неизвестный status", 200, { status: "sent" }],
  ["неизвестная тема", 200, { ...READY, topic: "constructor" }],
  ["пустой черновик", 200, { ...READY, draft: " " }],
]) {
  test(`неожиданный ответ (${name}): сервис недоступен`, async () => {
    const page = await openPageWithDraft();
    await page.answer(page.submit("Вторая заявка"), status, body);
    assertNoDraft(page);
    assert.match(page.screen().status, /сервис недоступен/);
  });
}

test("ответ не JSON: сервис недоступен", async () => {
  const page = await openPageWithDraft();
  page.submit("Вторая заявка").resolve({ status: 200, json: async () => JSON.parse("<html>") });
  await tick();
  assertNoDraft(page);
  assert.match(page.screen().status, /сервис недоступен/);
});

test("новая отправка отменяет прошлый запрос", () => {
  const page = openPage();
  const first = page.submit("Первая заявка");
  const second = page.submit("Вторая заявка");
  assert.equal(first.options.signal.aborted, true);
  assert.equal(second.options.signal.aborted, false);
});

for (const [name, finish] of [
  ["поздний успех", (page, request) => page.answer(request, 200, READY)],
  ["поздний manual_review", (page, request) => page.answer(request, 200, MANUAL_REVIEW)],
  ["поздняя ошибка", (page, request) => page.fail(request)],
]) {
  test(`${name} прошлого запроса не меняет экран ожидания`, async () => {
    const page = openPage();
    const first = page.submit("Первая заявка");
    page.submit("Вторая заявка");
    const expected = page.screen();
    await finish(page, first);
    assert.deepEqual(page.screen(), expected);
  });

  test(`${name} прошлого запроса не затирает новый результат`, async () => {
    const page = openPage();
    const first = page.submit("Первая заявка");
    await page.answer(page.submit("Вторая заявка"), 200, READY_2);
    const expected = page.screen();
    assert.equal(expected.draft, READY_2.draft);
    await finish(page, first);
    assert.deepEqual(page.screen(), expected);
  });
}

// Заголовки прошлого ответа уже пришли, а тело дочитывается после новой отправки.
for (const [name, finishBody] of [
  ["успех", (body) => body.resolve(READY)],
  ["ошибка", (body) => body.reject(new SyntaxError("Unexpected token"))],
]) {
  test(`поздний результат чтения тела (${name}) не затирает новый результат`, async () => {
    const page = openPage();
    let body;
    const bodyPromise = new Promise((resolve, reject) => { body = { resolve, reject }; });
    page.submit("Первая заявка").resolve({ status: 200, json: () => bodyPromise });
    await tick();
    await page.answer(page.submit("Вторая заявка"), 200, READY_2);
    const expected = page.screen();
    finishBody(body);
    await tick();
    assert.deepEqual(page.screen(), expected);
  });
}

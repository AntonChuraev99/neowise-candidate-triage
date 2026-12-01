import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { connect } from "node:net";
import { createInterface } from "node:readline";
import { after, before, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";

const MANUAL_REVIEW = { status: "manual_review", topic: null, draft: null };
const FAILURE_LABELS = ["[timeout]", "[error]", "[bad-json]", "[bad-topic]", "[empty-draft]"];

let child;
let baseUrl;

before(async () => {
  child = spawn(process.execPath, ["server.mjs"], {
    cwd: fileURLToPath(new URL("..", import.meta.url)),
    env: { ...process.env, PORT: "0" },
    stdio: ["ignore", "pipe", "inherit"],
  });
  const lines = createInterface({ input: child.stdout });
  [baseUrl] = await once(lines, "line", { signal: AbortSignal.timeout(5_000) });
});

after(async () => {
  if (!isAlive()) return;
  child.kill();
  await once(child, "exit");
});

const isAlive = () => child.exitCode === null && child.signalCode === null;
const post = (body) => fetch(`${baseUrl}/api/triage`, { method: "POST", body });
const postText = (text) => post(JSON.stringify({ text }));

async function openPost(contentLength) {
  const socket = connect(Number(new URL(baseUrl).port), "127.0.0.1").setNoDelay();
  await once(socket, "connect");
  socket.write(
    `POST /api/triage HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\nContent-Length: ${contentLength}\r\n\r\n`,
  );
  return socket;
}

for (const [name, body] of [
  ["битый JSON", '{"text":'],
  ["пустое тело", ""],
  ["null", "null"],
  ["массив", '["Заявка"]'],
  ["строка вместо объекта", '"Заявка"'],
  ["число вместо объекта", "1"],
  ["нет text", "{}"],
  ["text — число", '{"text":1}'],
  ["text — null", '{"text":null}'],
  ["text — массив", '{"text":["Заявка"]}'],
  ["пустая строка", '{"text":""}'],
  ["одни пробелы", '{"text":" \\n\\t "}'],
  ["невалидный UTF-8", Buffer.concat([Buffer.from('{"text":"Заявка '), Buffer.from([0xff]), Buffer.from('"}')])],
  ["BOM перед JSON", '\uFEFF{"text":"Заявка"}'],
  ["только U+200B", '{"text":"\\u200B"}'],
  ["только U+2060", '{"text":"\\u2060"}'],
  ["только U+FEFF", '{"text":"\\uFEFF"}'],
  ["только U+00AD", '{"text":"\\u00AD"}'],
  ["только U+3164", '{"text":"\\u3164"}'],
  ["только U+0000", '{"text":"\\u0000"}'],
  ["невидимые с пробелами", '{"text":" \\u200B\\u2060\\t\\uFEFF\\u00AD \\u3164\\u0000\\n"}'],
]) {
  test(`400 invalid_input: ${name}`, async () => {
    const response = await post(body);
    assert.equal(response.status, 400);
    assert.equal(await response.text(), '{"status":"invalid_input"}');
  });
}

for (const text of ["?", "👨‍👩‍👧", "❤️", "مرحبا", "\u200BЗа\u00ADяв\u2060ка\u0000"]) {
  test(`200 ready: ${JSON.stringify(text)}`, async () => {
    const response = await postText(text);
    assert.equal(response.status, 200);
    assert.equal((await response.json()).status, "ready");
  });
}

test("200 ready: кириллица разрезана посреди символа между двумя записями", async () => {
  const body = Buffer.from('{"text":"доставка"}');
  const middle = body.indexOf("д") + 1;
  const socket = await openPost(body.length);
  socket.write(body.subarray(0, middle));
  await delay(50);
  socket.write(body.subarray(middle));

  let reply = "";
  for await (const chunk of socket.setEncoding("utf8")) reply += chunk;
  assert.match(reply, /^HTTP\/1\.1 200 /);
  assert.match(reply, /"topic":"delivery"/);
});

test("200 ready", async () => {
  const response = await postText("Когда будет доставка?");
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), {
    status: "ready",
    topic: "delivery",
    draft: "Спасибо за обращение. Уточним детали заявки.",
  });
});

for (const label of FAILURE_LABELS) {
  test(`200 manual_review: ${label}`, async () => {
    const startedAt = performance.now();
    const response = await postText(`Заявка ${label}`);
    const body = await response.json();
    const elapsed = performance.now() - startedAt;

    assert.equal(response.status, 200);
    assert.deepEqual(body, MANUAL_REVIEW);
    assert.ok(elapsed < 900, `заняло ${elapsed} мс`);
  });
}

test("сервер жив после сбоев", async () => {
  const replies = await Promise.all([...FAILURE_LABELS.map(postText), post("{")]);
  await Promise.all(replies.map((reply) => reply.text()));
  const reply = await postText("Какая цена?");
  assert.equal((await reply.json()).status, "ready");
  assert.ok(isAlive());
});

test("GET / отдаёт страницу", async () => {
  const response = await fetch(`${baseUrl}/`);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("content-type"), "text/html; charset=utf-8");
  assert.match(await response.text(), /<title>Входящие заявки<\/title>/);
});

test("неизвестный путь и метод → 404", async () => {
  for (const [path, method] of [["/nope", "GET"], ["/api/triage", "GET"], ["/", "POST"]]) {
    const response = await fetch(`${baseUrl}${path}`, { method });
    assert.equal(response.status, 404);
    assert.deepEqual(await response.json(), { status: "not_found" });
  }
});

const timeoutBody = JSON.stringify({ text: "Заявка [timeout]" });

for (const [name, body] of [
  ["в середине тела", timeoutBody.slice(0, 10)],
  ["во время ожидания модели", timeoutBody],
]) {
  test(`клиент оборвал соединение ${name}: сервер жив`, async () => {
    const socket = await openPost(Buffer.byteLength(timeoutBody));
    socket.write(body);
    await delay(50);
    socket.destroy();

    // Этот запрос сам ждёт таймаут модели, поэтому оборванный к его концу уже обработан.
    const response = await post(timeoutBody);
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), MANUAL_REVIEW);
    assert.ok(isAlive());
  });
}

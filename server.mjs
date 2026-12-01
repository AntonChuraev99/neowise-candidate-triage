import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { hasText } from "./text.mjs";
import { triage } from "./triage.mjs";

const html = await readFile(new URL("./index.html", import.meta.url));

function json(response, status, body) {
  response.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
  response.end(JSON.stringify(body));
}

async function readBody(request) {
  const chunks = [];
  for await (const chunk of request) chunks.push(chunk);
  return Buffer.concat(chunks);
}

// Возвращает текст заявки или null, если тело не подходит под контракт.
function parseText(body) {
  let text;
  try {
    // Без fatal битые байты молча станут U+FFFD и уйдут в модель.
    const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
    text = JSON.parse(decoder.decode(body))?.text;
  } catch {
    return null;
  }
  return hasText(text) ? text : null;
}

async function handleTriage(request, response) {
  const text = parseText(await readBody(request));
  if (text === null) return json(response, 400, { status: "invalid_input" });
  return json(response, 200, await triage(text));
}

const server = createServer(async (request, response) => {
  if (request.method === "GET" && request.url === "/") {
    response.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    response.end(html);
    return;
  }
  if (request.method !== "POST" || request.url !== "/api/triage") {
    return json(response, 404, { status: "not_found" });
  }
  try {
    await handleTriage(request, response);
  } catch {
    json(response, 500, { status: "server_error" });
  }
});

server.listen(Number(process.env.PORT || 3000), "127.0.0.1", () => {
  console.log(`http://127.0.0.1:${server.address().port}`);
});

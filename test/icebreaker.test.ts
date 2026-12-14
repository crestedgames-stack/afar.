import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import { test } from "node:test";
import { QUESTIONS } from "../src/questions.ts";
import type { ReportRecord, ServerMessage } from "../src/protocol.ts";
import { createTranslator, type FetchLike } from "../src/translate.ts";
import { Sock, cookieHeader, startTestServer } from "./support.ts";

function icebreakers(log: ServerMessage[]): Extract<ServerMessage, { type: "icebreaker" }>[] {
  return log.filter((message): message is Extract<ServerMessage, { type: "icebreaker" }> => message.type === "icebreaker");
}

test("matched peers share one opening question and a cooldown blocks a burst", async () => {
  const server = await startTestServer();
  const sockets: Sock[] = [];
  try {
    const a = new Sock(server.wsUrl);
    const b = new Sock(server.wsUrl);
    sockets.push(a, b);
    await a.opened();
    await b.opened();
    a.send({ type: "join", country: "JP", language: "en", autoTranslate: true });
    b.send({ type: "join", country: "CA", language: "en", autoTranslate: true });
    const openingA = await a.next((message) => message.type === "icebreaker");
    const openingB = await b.next((message) => message.type === "icebreaker");
    assert.equal(openingA.type, "icebreaker");
    assert.equal(openingB.type, "icebreaker");
    assert.equal(openingA.text, openingB.text);
    assert.equal(openingA.label, "Icebreaker");
    assert.equal(openingB.label, "Icebreaker");
    assert.ok(QUESTIONS.includes(openingA.text));
    assert.equal(openingA.translatedText, undefined);
    assert.equal(openingA.clientTranslate, false);
    assert.equal(openingA.sourceLanguage, "en");
    assert.equal(openingA.targetLanguage, "en");
    const connected = a.log.find((message) => message.type === "status" && message.state === "connected");
    assert.ok(connected && connected.type === "status");
    assert.equal(connected.clientTranslate, true);

    for (let i = 0; i < 5; i += 1) {
      a.send({ type: "next_question" });
      b.send({ type: "next_question" });
    }
    await delay(200);
    assert.equal(icebreakers(a.log).length, 1);
    assert.equal(icebreakers(b.log).length, 1);

    await delay(3_400);
    b.send({ type: "next_question" });
    const nextA = await a.next((message) => message.type === "icebreaker" && message.label === "New question");
    const nextB = await b.next((message) => message.type === "icebreaker" && message.label === "New question");
    assert.equal(nextA.type, "icebreaker");
    assert.equal(nextB.type, "icebreaker");
    assert.equal(nextA.text, nextB.text);
    assert.notEqual(nextA.text, openingA.text);
    assert.ok(QUESTIONS.includes(nextA.text));
    a.send({ type: "next_question" });
    await delay(200);
    assert.equal(icebreakers(a.log).length, 2);
    assert.equal(icebreakers(b.log).length, 2);
  } finally {
    for (const socket of sockets) socket.close();
    await server.close();
  }
});

test("without DeepL the server relays languages and does not call MyMemory", async () => {
  let calls = 0;
  const fetchImpl: FetchLike = async () => {
    calls += 1;
    throw new Error("the server must not translate");
  };
  const server = await startTestServer({
    password: "test-admin-password",
    translator: createTranslator({ fetchImpl }),
  });
  const sockets: Sock[] = [];
  try {
    const form = await fetch(`${server.url}/admin/login`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: "password=test-admin-password",
      redirect: "manual",
    });
    const cookie = cookieHeader(form);
    const home = await fetch(server.url);
    const csp = home.headers.get("content-security-policy") ?? "";
    assert.match(csp, /connect-src [^;]*'self'[^;]*https:\/\/api\.mymemory\.translated\.net/);
    const a = new Sock(server.wsUrl);
    const b = new Sock(server.wsUrl);
    sockets.push(a, b);
    await a.opened();
    await b.opened();
    a.send({ type: "join", country: "US", language: "en", autoTranslate: true });
    b.send({ type: "join", country: "MX", language: "es", autoTranslate: true });

    const seenByEnglish = await a.next((message) => message.type === "system" && message.text.startsWith("Connected"));
    const seenBySpanish = await b.next((message) => message.type === "system" && message.text.startsWith("Connected"));
    assert.equal(seenByEnglish.type, "system");
    assert.equal(seenBySpanish.type, "system");
    assert.equal(seenByEnglish.text, "Connected with a stranger from Mexico · Spanish");
    assert.equal(seenBySpanish.text, "Connected with a stranger from United States · English");
    const statusB = await b.next((message) => message.type === "status" && message.state === "connected");
    assert.equal(statusB.type, "status");
    assert.equal(statusB.clientTranslate, true);

    const openingA = await a.next((message) => message.type === "icebreaker");
    const openingB = await b.next((message) => message.type === "icebreaker");
    assert.equal(openingA.type, "icebreaker");
    assert.equal(openingB.type, "icebreaker");
    assert.equal(openingA.text, openingB.text);
    assert.equal(openingA.translatedText, undefined);
    assert.equal(openingA.clientTranslate, false);
    assert.equal(openingA.sourceLanguage, "en");
    assert.equal(openingA.targetLanguage, "en");
    assert.equal(openingB.translatedText, undefined);
    assert.equal(openingB.clientTranslate, true);
    assert.equal(openingB.sourceLanguage, "en");
    assert.equal(openingB.targetLanguage, "es");

    a.send({ type: "message", text: "hello" });
    const toSpanish = await b.next((message) => message.type === "chat");
    assert.equal(toSpanish.type, "chat");
    assert.equal(toSpanish.text, "hello");
    assert.equal(toSpanish.originalText, "hello");
    assert.equal(toSpanish.translatedText, undefined);
    assert.equal(toSpanish.sourceLanguage, "en");
    assert.equal(toSpanish.targetLanguage, "es");
    assert.equal(toSpanish.clientTranslate, true);

    b.send({ type: "message", text: "hola" });
    const toEnglish = await a.next((message) => message.type === "chat");
    assert.equal(toEnglish.type, "chat");
    assert.equal(toEnglish.text, "hola");
    assert.equal(toEnglish.translatedText, undefined);
    assert.equal(toEnglish.sourceLanguage, "es");
    assert.equal(toEnglish.targetLanguage, "en");
    assert.equal(toEnglish.clientTranslate, true);

    b.send({ type: "auto_translate", enabled: false });
    await delay(30);
    a.send({ type: "message", text: "again" });
    const raw = await b.next((message) => message.type === "chat" && message.text === "again");
    assert.equal(raw.type, "chat");
    assert.equal(raw.translatedText, undefined);
    assert.equal(raw.clientTranslate, false);
    assert.equal(raw.sourceLanguage, "en");
    assert.equal(raw.targetLanguage, "es");
    assert.equal(calls, 0);

    b.send({ type: "report", reason: "spam", note: "check both languages" });
    await b.next((message) => message.type === "report_received");
    await delay(30);
    const listed = await fetch(`${server.url}/admin/api/reports`, { headers: { cookie } });
    assert.equal(listed.status, 200);
    const payload = await listed.json() as { reports: ReportRecord[] };
    const saved = payload.reports[0];
    assert.ok(saved);
    assert.equal(saved.transcript.some((line) => line.from === "icebreaker" && line.text === openingA.text && line.translatedText === undefined), true);
    assert.equal(saved.transcript.some((line) => line.from === "stranger" && line.text === "hello" && line.translatedText === undefined), true);
    assert.equal(saved.transcript.some((line) => line.from === "reporter" && line.text === "hola" && line.translatedText === undefined), true);
    assert.equal(saved.transcript.some((line) => line.translatedText), false);

    const page = await fetch(`${server.url}/admin`, { headers: { cookie } });
    assert.equal(page.status, 200);
    const html = await page.text();
    assert.equal(html.includes("Icebreaker"), true);
    assert.equal(html.includes(">hello<"), true);
    assert.equal(html.includes("<script"), false);
  } finally {
    for (const socket of sockets) socket.close();
    await server.close();
  }
});

test("DeepL still translates on the server and tells the client not to", async () => {
  const calls: string[] = [];
  const fetchImpl: FetchLike = async (input, init) => {
    calls.push(String(input));
    const body = JSON.parse(String(init?.body)) as { text?: string[]; target_lang?: string };
    const q = body.text?.[0] ?? "";
    const target = (body.target_lang ?? "ES").toLowerCase();
    return new Response(JSON.stringify({ translations: [{ text: `${target}:${q}` }] }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  };
  const server = await startTestServer({
    password: "test-admin-password",
    translator: createTranslator({ deeplApiKey: "test-key", fetchImpl }),
  });
  const sockets: Sock[] = [];
  try {
    const form = await fetch(`${server.url}/admin/login`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: "password=test-admin-password",
      redirect: "manual",
    });
    const cookie = cookieHeader(form);
    const a = new Sock(server.wsUrl);
    const b = new Sock(server.wsUrl);
    sockets.push(a, b);
    await a.opened();
    await b.opened();
    a.send({ type: "join", country: "US", language: "en", autoTranslate: true });
    b.send({ type: "join", country: "MX", language: "es", autoTranslate: true });

    const statusA = await a.next((message) => message.type === "status" && message.state === "connected");
    assert.equal(statusA.type, "status");
    assert.equal(statusA.clientTranslate, false);

    const openingA = await a.next((message) => message.type === "icebreaker");
    const openingB = await b.next((message) => message.type === "icebreaker");
    assert.equal(openingA.type, "icebreaker");
    assert.equal(openingB.type, "icebreaker");
    assert.equal(openingA.text, openingB.text);
    assert.equal(openingA.translatedText, undefined);
    assert.equal(openingA.clientTranslate, undefined);
    assert.equal(openingB.translatedText, `es:${openingB.text}`);
    assert.equal(openingB.sourceLanguage, "en");
    assert.equal(openingB.clientTranslate, undefined);

    a.send({ type: "message", text: "hello" });
    const toSpanish = await b.next((message) => message.type === "chat");
    assert.equal(toSpanish.type, "chat");
    assert.equal(toSpanish.text, "hello");
    assert.equal(toSpanish.originalText, "hello");
    assert.equal(toSpanish.translatedText, "es:hello");
    assert.equal(toSpanish.sourceLanguage, "en");
    assert.equal(toSpanish.clientTranslate, undefined);

    b.send({ type: "message", text: "hola" });
    const toEnglish = await a.next((message) => message.type === "chat");
    assert.equal(toEnglish.type, "chat");
    assert.equal(toEnglish.translatedText, "en:hola");
    assert.equal(toEnglish.sourceLanguage, "es");
    assert.ok(calls.every((url) => url.startsWith("https://api-free.deepl.com/")));

    b.send({ type: "report", reason: "spam", note: "check both languages" });
    await b.next((message) => message.type === "report_received");
    await delay(30);
    const listed = await fetch(`${server.url}/admin/api/reports`, { headers: { cookie } });
    const payload = await listed.json() as { reports: ReportRecord[] };
    const saved = payload.reports[0];
    assert.ok(saved);
    assert.equal(saved.transcript.some((line) => line.from === "icebreaker" && line.text === openingA.text && line.translatedText === `es:${openingA.text}`), true);
    assert.equal(saved.transcript.some((line) => line.from === "stranger" && line.text === "hello" && line.translatedText === "es:hello" && line.sourceLanguage === "en"), true);
    assert.equal(saved.transcript.some((line) => line.from === "reporter" && line.text === "hola" && line.translatedText === "en:hola"), true);
    const page = await fetch(`${server.url}/admin`, { headers: { cookie } });
    const html = await page.text();
    assert.equal(html.includes("es:hello"), true);
    assert.equal(html.includes("Translated"), true);
  } finally {
    for (const socket of sockets) socket.close();
    await server.close();
  }
});

test("two people who share a language still get the English icebreaker marked for the browser", async () => {
  let fetches = 0;
  const fetchImpl: FetchLike = async () => {
    fetches += 1;
    throw new Error("the server must not translate");
  };
  const server = await startTestServer({ translator: createTranslator({ fetchImpl }) });
  const sockets: Sock[] = [];
  try {
    const a = new Sock(server.wsUrl);
    const b = new Sock(server.wsUrl);
    sockets.push(a, b);
    await a.opened();
    await b.opened();
    a.send({ type: "join", country: "MX", language: "es", autoTranslate: true });
    b.send({ type: "join", country: "ES", language: "es", autoTranslate: true });
    const openingA = await a.next((message) => message.type === "icebreaker");
    const openingB = await b.next((message) => message.type === "icebreaker");
    assert.equal(openingA.type, "icebreaker");
    assert.equal(openingB.type, "icebreaker");
    assert.equal(openingA.text, openingB.text);
    assert.equal(openingA.translatedText, undefined);
    assert.equal(openingB.translatedText, undefined);
    assert.equal(openingA.clientTranslate, true);
    assert.equal(openingB.clientTranslate, true);
    assert.equal(openingA.sourceLanguage, "en");
    assert.equal(openingA.targetLanguage, "es");
    assert.equal(openingB.targetLanguage, "es");
    assert.equal(fetches, 0);
    const connected = await a.next((message) => message.type === "system" && message.text.startsWith("Connected"));
    assert.equal(connected.type, "system");
    assert.equal(connected.text, "Connected with a stranger · Spain");
    a.send({ type: "message", text: "hola" });
    const echoed = await b.next((message) => message.type === "chat");
    assert.equal(echoed.type, "chat");
    assert.equal(echoed.text, "hola");
    assert.equal(echoed.translatedText, undefined);
    assert.equal(echoed.clientTranslate, false);
    assert.equal(echoed.sourceLanguage, "es");
    assert.equal(echoed.targetLanguage, "es");
    assert.equal(fetches, 0);
  } finally {
    for (const socket of sockets) socket.close();
    await server.close();
  }
});

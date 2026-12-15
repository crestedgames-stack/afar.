import assert from "node:assert/strict";
import { test } from "node:test";
import {
  DEFAULT_GEMINI_MODEL,
  GEMINI_TRANSLATE_MAX,
  createMinuteLimiter,
  geminiApiKey,
  geminiModel,
  translateWithGemini,
} from "../src/gemini.ts";
import { DEFAULT_TRANSLATE_EMAIL } from "../src/mymemory.ts";
import { Sock, startTestServer } from "./support.ts";

test("Gemini key, model, and per-minute limit", () => {
  assert.equal(geminiApiKey({}), "");
  assert.equal(geminiApiKey({ GOOGLE_GENERATIVE_AI_API_KEY: " google " }), "google");
  assert.equal(geminiApiKey({ GEMINI_API_KEY: "gemini", GOOGLE_GENERATIVE_AI_API_KEY: "google" }), "gemini");
  assert.equal(geminiModel({}), DEFAULT_GEMINI_MODEL);
  assert.equal(geminiModel({ GEMINI_MODEL: " gemini-2.0-flash " }), "gemini-2.0-flash");
  const allow = createMinuteLimiter(2, 60_000);
  assert.equal(allow("1.2.3.4", 1_000), true);
  assert.equal(allow("1.2.3.4", 1_100), true);
  assert.equal(allow("1.2.3.4", 1_200), false);
  assert.equal(allow("1.2.3.4", 61_200), true);
  assert.equal(DEFAULT_TRANSLATE_EMAIL.includes("@"), true);
});

test("Gemini translate uses a strict prompt and a missing key or 429 returns the original", async () => {
  const calls: { url: string; key: string; prompt: string }[] = [];
  const ok = await translateWithGemini({
    text: "你好",
    source: "zh",
    target: "es",
    apiKey: "secret",
    model: "gemini-2.5-flash-lite",
    fetchImpl: async (input, init) => {
      const headers = init?.headers as Record<string, string>;
      const body = JSON.parse(String(init?.body)) as { contents: { parts: { text: string }[] }[] };
      calls.push({
        url: String(input),
        key: headers["x-goog-api-key"] ?? "",
        prompt: body.contents[0]?.parts[0]?.text ?? "",
      });
      return new Response(JSON.stringify({
        candidates: [{ content: { parts: [{ text: "\"Hola\"" }] } }],
      }), { status: 200, headers: { "content-type": "application/json" } });
    },
  });
  assert.deepEqual(ok, { text: "Hola", translated: true });
  assert.equal(calls[0]?.url, "https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash-lite:generateContent");
  assert.equal(calls[0]?.key, "secret");
  assert.match(calls[0]?.prompt ?? "", /only the translation/);
  assert.match(calls[0]?.prompt ?? "", /你好/);

  const missing = await translateWithGemini({
    text: "你好",
    source: "zh",
    target: "es",
    apiKey: "",
    model: DEFAULT_GEMINI_MODEL,
    fetchImpl: async () => {
      throw new Error("should not be called");
    },
  });
  assert.deepEqual(missing, { text: "你好", translated: false });

  const limited = await translateWithGemini({
    text: "你好",
    source: "zh",
    target: "es",
    apiKey: "secret",
    model: DEFAULT_GEMINI_MODEL,
    fetchImpl: async () => new Response("slow down", { status: 429 }),
  });
  assert.deepEqual(limited, { text: "你好", translated: false });

  const tooLong = "字".repeat(GEMINI_TRANSLATE_MAX + 1);
  const huge = await translateWithGemini({
    text: tooLong,
    source: "zh",
    target: "es",
    apiKey: "secret",
    model: DEFAULT_GEMINI_MODEL,
    fetchImpl: async () => {
      throw new Error("should not be called");
    },
  });
  assert.equal(huge.translated, false);
  assert.equal(huge.text, tooLong);
});

test("translate API requires a live session and uses Gemini only inside the limit", async () => {
  let fetches = 0;
  const server = await startTestServer({
    env: { GEMINI_API_KEY: "test-key" },
    translatePerMinute: 2,
    geminiFetch: async () => {
      fetches += 1;
      return new Response(JSON.stringify({
        candidates: [{ content: { parts: [{ text: "Hola" }] } }],
      }), { status: 200, headers: { "content-type": "application/json" } });
    },
  });
  const sockets: Sock[] = [];
  try {
    const denied = await fetch(`${server.url}/api/translate`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ text: "你好", source: "zh", target: "es" }),
    });
    assert.equal(denied.status, 401);

    const sock = new Sock(server.wsUrl);
    sockets.push(sock);
    await sock.opened();
    const hello = await sock.next((message) => message.type === "hello");
    assert.equal(hello.type, "hello");
    assert.equal(hello.translateEmail, "solarmagnet50@mail.grokbot.com");
    const page = await fetch(server.url);
    const html = await page.text();
    assert.match(html, /content="solarmagnet50@mail.grokbot.com"/);
    assert.equal(html.includes("__AFAR_TRANSLATE_EMAIL__"), false);

    const headers = {
      "content-type": "application/json",
      "x-afar-session": hello.session,
    };
    const first = await fetch(`${server.url}/api/translate`, {
      method: "POST",
      headers,
      body: JSON.stringify({ text: "你好", source: "zh", target: "es" }),
    });
    assert.deepEqual(await first.json(), { text: "Hola", translated: true });
    const second = await fetch(`${server.url}/api/translate`, {
      method: "POST",
      headers,
      body: JSON.stringify({ text: "你好", source: "zh", target: "es" }),
    });
    assert.equal(second.status, 200);
    const third = await fetch(`${server.url}/api/translate`, {
      method: "POST",
      headers,
      body: JSON.stringify({ text: "你好", source: "zh", target: "es" }),
    });
    assert.deepEqual(await third.json(), { text: "你好", translated: false });
    assert.equal(fetches, 2);

    const long = await fetch(`${server.url}/api/translate`, {
      method: "POST",
      headers,
      body: JSON.stringify({ text: "字".repeat(GEMINI_TRANSLATE_MAX + 1), source: "zh", target: "es" }),
    });
    const longBody = await long.json() as { translated: boolean };
    assert.equal(longBody.translated, false);
    assert.equal(fetches, 2);
  } finally {
    for (const socket of sockets) socket.close();
    await server.close();
  }
});

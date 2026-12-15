import assert from "node:assert/strict";
import { test } from "node:test";
import {
  MYMEMORY_ORIGIN,
  TRANSLATE_CACHE_LIMIT,
  createMyMemoryTranslator,
  needsTranslation,
  shouldClientTranslate,
  type FetchLike,
} from "../src/mymemory.ts";

function memory(text: string, extra: Record<string, unknown> = {}): Response {
  return new Response(JSON.stringify({
    responseData: { translatedText: text },
    responseStatus: 200,
    quotaFinished: false,
    ...extra,
  }), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
}

test("the browser skips a call when the languages match or the text has no letters", async () => {
  let calls = 0;
  const fetchImpl: FetchLike = async () => {
    calls += 1;
    return memory("nope");
  };
  const translator = createMyMemoryTranslator({ fetchImpl });
  assert.equal(needsTranslation("hello"), true);
  assert.equal(needsTranslation("???"), false);
  assert.equal(needsTranslation("😊👍"), false);
  assert.equal(needsTranslation("123"), false);
  assert.equal(needsTranslation("   "), false);
  for (const sample of ["", "   ", "???", "😊", "...", "123"]) {
    const skipped = await translator.translate(sample, "en", "es");
    assert.deepEqual(skipped, { text: sample, translated: false });
  }
  const same = await translator.translate("hello", "en", "en");
  assert.deepEqual(same, { text: "hello", translated: false });
  const regional = await translator.translate("hello", "en-US", "EN");
  assert.deepEqual(regional, { text: "hello", translated: false });
  assert.equal(calls, 0);
  assert.equal(shouldClientTranslate({ clientTranslate: true, autoTranslate: true, text: "hello", from: "en", to: "es" }), true);
  assert.equal(shouldClientTranslate({ clientTranslate: true, autoTranslate: true, text: "hello", from: "en", to: "en" }), false);
  assert.equal(shouldClientTranslate({ clientTranslate: true, autoTranslate: true, text: "hello", from: "en-US", to: "EN" }), false);
  assert.equal(shouldClientTranslate({ clientTranslate: false, autoTranslate: true, text: "hello", from: "en", to: "es" }), false);
  assert.equal(shouldClientTranslate({ clientTranslate: true, autoTranslate: false, text: "hello", from: "en", to: "es" }), false);
  assert.equal(shouldClientTranslate({ clientTranslate: true, autoTranslate: true, text: "???", from: "en", to: "es" }), false);
  assert.equal(shouldClientTranslate({
    clientTranslate: true,
    autoTranslate: true,
    text: "hello",
    from: "en",
    to: "es",
    translatedText: "hola",
  }), false);
});

test("MyMemory translations are cached and repeated greetings do not call again", async () => {
  const urls: string[] = [];
  const fetchImpl: FetchLike = async (input) => {
    const url = new URL(String(input));
    urls.push(url.toString());
    assert.equal(url.origin, MYMEMORY_ORIGIN);
    assert.equal(url.pathname, "/get");
    assert.equal(url.searchParams.get("langpair"), "en|es");
    assert.equal(url.searchParams.get("q"), "hello");
    assert.equal(url.searchParams.get("de"), "solarmagnet50@mail.grokbot.com");
    return memory("hola");
  };
  const translator = createMyMemoryTranslator({ fetchImpl });
  const first = await translator.translate("hello", "en", "es");
  const second = await translator.translate("hello", "en", "es");
  assert.deepEqual(first, { text: "hola", translated: true });
  assert.deepEqual(second, { text: "hola", translated: true });
  assert.equal(urls.length, 1);
});

test("Chinese uses MyMemory's zh-CN code", async () => {
  let pair = "";
  const translator = createMyMemoryTranslator({
    fetchImpl: async (input) => {
      pair = new URL(String(input)).searchParams.get("langpair") ?? "";
      return memory("你好");
    },
  });
  const result = await translator.translate("hello", "en", "zh");
  assert.equal(pair, "en|zh-CN");
  assert.equal(result.translated, true);
  assert.equal(result.text, "你好");
});

test("a full cache of 500 evicts the least recently used translation", async () => {
  let fetches = 0;
  const translator = createMyMemoryTranslator({
    fetchImpl: async (input) => {
      fetches += 1;
      const q = new URL(String(input)).searchParams.get("q") ?? "";
      return memory(`t:${q}`);
    },
  });
  for (let i = 0; i < TRANSLATE_CACHE_LIMIT; i += 1) {
    const result = await translator.translate(`m${i}`, "en", "es");
    assert.equal(result.text, `t:m${i}`);
  }
  assert.equal(fetches, TRANSLATE_CACHE_LIMIT);
  await translator.translate("m499", "en", "es");
  assert.equal(fetches, TRANSLATE_CACHE_LIMIT);
  await translator.translate("fresh", "en", "es");
  assert.equal(fetches, TRANSLATE_CACHE_LIMIT + 1);
  await translator.translate("m1", "en", "es");
  assert.equal(fetches, TRANSLATE_CACHE_LIMIT + 1);
  const evicted = await translator.translate("m0", "en", "es");
  assert.equal(evicted.text, "t:m0");
  assert.equal(fetches, TRANSLATE_CACHE_LIMIT + 2);
});

test("timeouts, errors, quota warnings, and identical text fall back to the original", async () => {
  const hang: FetchLike = (_input, init) => new Promise((_resolve, reject) => {
    init?.signal?.addEventListener("abort", () => {
      reject(Object.assign(new Error("aborted"), { name: "AbortError" }));
    });
  });
  const timed = createMyMemoryTranslator({ fetchImpl: hang, timeoutMs: 20 });
  assert.deepEqual(await timed.translate("hello", "en", "es"), { text: "hello", translated: false, fallback: true });

  const broken = createMyMemoryTranslator({
    fetchImpl: async () => {
      throw new Error("offline");
    },
  });
  assert.deepEqual(await broken.translate("hello", "en", "es"), { text: "hello", translated: false, fallback: true });

  const http = createMyMemoryTranslator({
    fetchImpl: async () => new Response("nope", { status: 503 }),
  });
  assert.deepEqual(await http.translate("hello", "en", "es"), { text: "hello", translated: false, fallback: true });

  const garbage = createMyMemoryTranslator({
    fetchImpl: async () => new Response("not-json", { status: 200, headers: { "content-type": "application/json" } }),
  });
  assert.deepEqual(await garbage.translate("hello", "en", "es"), { text: "hello", translated: false, fallback: true });

  const quota = createMyMemoryTranslator({
    fetchImpl: async () => memory("MYMEMORY WARNING: YOU USED ALL AVAILABLE FREE TRANSLATIONS FOR TODAY", {
      quotaFinished: true,
      responseStatus: 429,
    }),
  });
  assert.deepEqual(await quota.translate("hello", "en", "es"), { text: "hello", translated: false, fallback: true });

  const warningOnly = createMyMemoryTranslator({
    fetchImpl: async () => memory("MYMEMORY WARNING: quota"),
  });
  assert.deepEqual(await warningOnly.translate("hello", "en", "es"), { text: "hello", translated: false, fallback: true });

  const details = createMyMemoryTranslator({
    fetchImpl: async () => memory("hola", { responseDetails: "MYMEMORY WARNING: quota" }),
  });
  assert.deepEqual(await details.translate("hello", "en", "es"), { text: "hello", translated: false, fallback: true });

  let identicalCalls = 0;
  const identical = createMyMemoryTranslator({
    fetchImpl: async () => {
      identicalCalls += 1;
      return memory("hello");
    },
  });
  assert.deepEqual(await identical.translate("hello", "en", "fr"), { text: "hello", translated: false, fallback: true });
  assert.deepEqual(await identical.translate("hello", "en", "fr"), { text: "hello", translated: false, fallback: true });
  assert.equal(identicalCalls, 2);
});

test("the contact email is sent on every request and can be overridden", async () => {
  let seen = "";
  const translator = createMyMemoryTranslator({
    contactEmail: " owner@example.com ",
    fetchImpl: async (input) => {
      seen = new URL(String(input)).searchParams.get("de") ?? "";
      return memory("hola");
    },
  });
  await translator.translate("hello", "en", "es");
  assert.equal(seen, "owner@example.com");
  let fallbackEmail = "";
  const fallback = createMyMemoryTranslator({
    contactEmail: "not-an-email",
    fetchImpl: async (input) => {
      fallbackEmail = new URL(String(input)).searchParams.get("de") ?? "";
      return memory("hola");
    },
  });
  await fallback.translate("hi", "en", "fr");
  assert.equal(fallbackEmail, "solarmagnet50@mail.grokbot.com");
});

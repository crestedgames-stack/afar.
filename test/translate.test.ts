import assert from "node:assert/strict";
import { test } from "node:test";
import { TRANSLATE_CACHE_LIMIT, createTranslator, needsTranslation, type FetchLike } from "../src/translate.ts";

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function memory(text: string, extra: Record<string, unknown> = {}): Response {
  return json({
    responseData: { translatedText: text },
    responseStatus: 200,
    quotaFinished: false,
    ...extra,
  });
}

test("same language, empty text, punctuation, and emoji skip the network", async () => {
  let calls = 0;
  const fetchImpl: FetchLike = async () => {
    calls += 1;
    return memory("nope");
  };
  const translator = createTranslator({ fetchImpl });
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
});

test("MyMemory translations are cached and repeated greetings do not call again", async () => {
  const urls: string[] = [];
  const fetchImpl: FetchLike = async (input) => {
    const url = new URL(String(input));
    urls.push(url.toString());
    assert.equal(url.searchParams.get("langpair"), "en|es");
    assert.equal(url.searchParams.get("q"), "hello");
    assert.equal(url.searchParams.get("de"), "owner@example.com");
    return memory("hola");
  };
  const translator = createTranslator({ fetchImpl, myMemoryEmail: " owner@example.com " });
  const first = await translator.translate("hello", "en", "es");
  const second = await translator.translate("hello", "en", "es");
  assert.deepEqual(first, { text: "hola", translated: true });
  assert.deepEqual(second, { text: "hola", translated: true });
  assert.equal(urls.length, 1);
  assert.match(urls[0] ?? "", /^https:\/\/api\.mymemory\.translated\.net\/get\?/);
});

test("Chinese uses MyMemory's zh-CN code", async () => {
  let pair = "";
  const translator = createTranslator({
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
  const translator = createTranslator({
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
  const timed = createTranslator({ fetchImpl: hang, timeoutMs: 20 });
  assert.deepEqual(await timed.translate("hello", "en", "es"), { text: "hello", translated: false });

  const broken = createTranslator({
    fetchImpl: async () => {
      throw new Error("offline");
    },
  });
  assert.deepEqual(await broken.translate("hello", "en", "es"), { text: "hello", translated: false });

  const http = createTranslator({
    fetchImpl: async () => new Response("nope", { status: 503 }),
  });
  assert.deepEqual(await http.translate("hello", "en", "es"), { text: "hello", translated: false });

  const garbage = createTranslator({
    fetchImpl: async () => new Response("not-json", { status: 200, headers: { "content-type": "application/json" } }),
  });
  assert.deepEqual(await garbage.translate("hello", "en", "es"), { text: "hello", translated: false });

  const quota = createTranslator({
    fetchImpl: async () => memory("MYMEMORY WARNING: YOU USED ALL AVAILABLE FREE TRANSLATIONS FOR TODAY", {
      quotaFinished: true,
      responseStatus: 429,
    }),
  });
  assert.deepEqual(await quota.translate("hello", "en", "es"), { text: "hello", translated: false });

  const warningOnly = createTranslator({
    fetchImpl: async () => memory("MYMEMORY WARNING: quota"),
  });
  assert.deepEqual(await warningOnly.translate("hello", "en", "es"), { text: "hello", translated: false });

  let identicalCalls = 0;
  const identical = createTranslator({
    fetchImpl: async () => {
      identicalCalls += 1;
      return memory("hello");
    },
  });
  assert.deepEqual(await identical.translate("hello", "en", "fr"), { text: "hello", translated: false });
  assert.deepEqual(await identical.translate("hello", "en", "fr"), { text: "hello", translated: false });
  assert.equal(identicalCalls, 2);
});

test("DeepL is used when a key is set and a failure still returns the original", async () => {
  const calls: { url: string; auth: string; body: { text?: string[]; source_lang?: string; target_lang?: string } }[] = [];
  const translator = createTranslator({
    deeplApiKey: "test-key",
    fetchImpl: async (input, init) => {
      const headers = init?.headers as Record<string, string>;
      calls.push({
        url: String(input),
        auth: headers.Authorization ?? "",
        body: JSON.parse(String(init?.body)) as { text?: string[]; source_lang?: string; target_lang?: string },
      });
      return json({ translations: [{ text: "hola" }] });
    },
  });
  const result = await translator.translate("hello", "en", "es");
  assert.deepEqual(result, { text: "hola", translated: true });
  assert.equal(calls.length, 1);
  assert.equal(calls[0]?.url, "https://api-free.deepl.com/v2/translate");
  assert.equal(calls[0]?.auth, "DeepL-Auth-Key test-key");
  assert.deepEqual(calls[0]?.body.text, ["hello"]);
  assert.equal(calls[0]?.body.source_lang, "EN");
  assert.equal(calls[0]?.body.target_lang, "ES");
  const cached = await translator.translate("hello", "en", "es");
  assert.equal(cached.text, "hola");
  assert.equal(calls.length, 1);

  const failed = createTranslator({
    deeplApiKey: "test-key",
    fetchImpl: async () => new Response("quota", { status: 456 }),
  });
  assert.deepEqual(await failed.translate("hello", "en", "ja"), { text: "hello", translated: false });
});

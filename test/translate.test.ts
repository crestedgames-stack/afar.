import assert from "node:assert/strict";
import { test } from "node:test";
import { createTranslator, needsTranslation, type FetchLike } from "../src/translate.ts";

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

async function captureWarnings(run: (warnings: string[]) => Promise<void>) {
  const warnings: string[] = [];
  const original = console.warn;
  console.warn = (...args: unknown[]) => {
    const text = args.map((item) => String(item)).join(" ");
    if (text.startsWith("DeepL translation failed")) warnings.push(text);
    original.apply(console, args);
  };
  try {
    await run(warnings);
  } finally {
    console.warn = original;
  }
}

test("without a DeepL key the server translator does not call the network", async () => {
  await captureWarnings(async (warnings) => {
    let calls = 0;
    const fetchImpl: FetchLike = async () => {
      calls += 1;
      return json({ translations: [{ text: "hola" }] });
    };
    const translator = createTranslator({ fetchImpl });
    assert.equal(translator.clientTranslate, true);
    assert.equal(needsTranslation("hello"), true);
    assert.deepEqual(await translator.translate("hello", "en", "es"), { text: "hello", translated: false });
    assert.deepEqual(await translator.translate("   ", "en", "es"), { text: "   ", translated: false });
    assert.equal(calls, 0);
    assert.deepEqual(warnings, []);
  });
});

test("DeepL is used when a key is set and repeated text is cached", async () => {
  await captureWarnings(async (warnings) => {
    const calls: { url: string; auth: string; body: { text?: string[]; source_lang?: string; target_lang?: string } }[] = [];
    const translator = createTranslator({
      deeplApiKey: " test-key ",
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
    assert.equal(translator.clientTranslate, false);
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
    assert.deepEqual(await translator.translate("hello", "en", "en"), { text: "hello", translated: false });
    assert.equal(calls.length, 1);
    assert.deepEqual(warnings, []);
  });
});

test("DeepL failures are logged and fall back to the original", async () => {
  await captureWarnings(async (warnings) => {
    const failed = createTranslator({
      deeplApiKey: "test-key",
      fetchImpl: async () => new Response("quota", { status: 456 }),
    });
    assert.deepEqual(await failed.translate("hello", "en", "ja"), { text: "hello", translated: false });
    assert.match(warnings.join("\n"), /DeepL translation failed: HTTP 456/);

    warnings.length = 0;
    const broken = createTranslator({
      deeplApiKey: "test-key",
      fetchImpl: async () => {
        throw new Error("offline");
      },
    });
    assert.deepEqual(await broken.translate("hello", "en", "ja"), { text: "hello", translated: false });
    assert.match(warnings.join("\n"), /DeepL translation failed: offline/);

    warnings.length = 0;
    const garbage = createTranslator({
      deeplApiKey: "test-key",
      fetchImpl: async () => new Response("not-json", { status: 200, headers: { "content-type": "application/json" } }),
    });
    assert.deepEqual(await garbage.translate("hello", "en", "ja"), { text: "hello", translated: false });
    assert.match(warnings.join("\n"), /DeepL translation failed: unexpected response/);

    warnings.length = 0;
    const hang: FetchLike = (_input, init) => new Promise((_resolve, reject) => {
      init?.signal?.addEventListener("abort", () => {
        reject(Object.assign(new Error("aborted"), { name: "AbortError" }));
      });
    });
    const timed = createTranslator({ deeplApiKey: "test-key", fetchImpl: hang, timeoutMs: 20 });
    assert.deepEqual(await timed.translate("hello", "en", "es"), { text: "hello", translated: false });
    assert.match(warnings.join("\n"), /DeepL translation failed: aborted/);
  });
});

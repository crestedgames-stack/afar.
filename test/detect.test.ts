import assert from "node:assert/strict";
import { test } from "node:test";
import { detectSourceLanguage } from "../src/detect.ts";
import { translateVisitorText } from "../src/visitor-translate.ts";
import type { MyMemoryTranslator, Translation } from "../src/mymemory.ts";

test("script detection overrides an English sender setting", () => {
  assert.deepEqual(detectSourceLanguage("你好！", "en"), { code: "zh", latin: false });
  assert.deepEqual(detectSourceLanguage("こんにちは", "en"), { code: "ja", latin: false });
  assert.deepEqual(detectSourceLanguage("カタカナ", "en"), { code: "ja", latin: false });
  assert.deepEqual(detectSourceLanguage("안녕하세요", "en"), { code: "ko", latin: false });
  assert.deepEqual(detectSourceLanguage("Привет", "en"), { code: "ru", latin: false });
  assert.deepEqual(detectSourceLanguage("Привіт", "uk"), { code: "uk", latin: false });
  assert.deepEqual(detectSourceLanguage("مرحبا", "en"), { code: "ar", latin: false });
  assert.deepEqual(detectSourceLanguage("مرحبا", "fa"), { code: "fa", latin: false });
  assert.deepEqual(detectSourceLanguage("สวัสดี", "en"), { code: "th", latin: false });
  assert.deepEqual(detectSourceLanguage("नमस्ते", "en"), { code: "hi", latin: false });
  assert.equal(detectSourceLanguage("Hola amigo", "en").latin, true);
  assert.equal(detectSourceLanguage("Hola amigo", "en").code, "en");
});

function memory(calls: string[], impl: (from: string, to: string, autodetect: boolean) => Translation): MyMemoryTranslator {
  return {
    async translate(text, from, to, options) {
      calls.push(`${options?.autodetect ? "auto" : from}|${to}:${text}`);
      return impl(from, to, options?.autodetect === true);
    },
  };
}

test("Chinese typed under an English setting is translated from Chinese", async () => {
  const calls: string[] = [];
  const result = await translateVisitorText({
    text: "你好！",
    senderLanguage: "en",
    targetLanguage: "es",
    memory: memory(calls, () => ({ text: "¡Hola!", translated: true })),
  });
  assert.deepEqual(result, { text: "¡Hola!", translated: true, sourceLanguage: "zh" });
  assert.deepEqual(calls, ["zh|es:你好！"]);
});

test("Latin text uses MyMemory autodetect and keeps the detected language", async () => {
  const calls: string[] = [];
  const result = await translateVisitorText({
    text: "Bonjour ami",
    senderLanguage: "en",
    targetLanguage: "es",
    memory: memory(calls, () => ({ text: "Hola amigo", translated: true, detectedLanguage: "fr" })),
  });
  assert.equal(calls[0]?.startsWith("auto|es:"), true);
  assert.equal(result.sourceLanguage, "fr");
  assert.equal(result.translated, true);
});

test("a MyMemory quota warning asks the server fallback once", async () => {
  const calls: string[] = [];
  const fallback: string[] = [];
  const result = await translateVisitorText({
    text: "你好",
    senderLanguage: "en",
    targetLanguage: "es",
    memory: memory(calls, () => ({ text: "你好", translated: false, fallback: true })),
    fallback: async (text, source, target) => {
      fallback.push(`${source}|${target}:${text}`);
      return { text: "Hola", translated: true };
    },
  });
  assert.deepEqual(calls, ["zh|es:你好"]);
  assert.deepEqual(fallback, ["zh|es:你好"]);
  assert.deepEqual(result, { text: "Hola", translated: true, sourceLanguage: "zh" });
});

test("the same detected language skips the network", async () => {
  const calls: string[] = [];
  const result = await translateVisitorText({
    text: "你好",
    senderLanguage: "en",
    targetLanguage: "zh",
    memory: memory(calls, () => ({ text: "nope", translated: true })),
  });
  assert.equal(calls.length, 0);
  assert.deepEqual(result, { text: "你好", translated: false, sourceLanguage: "zh" });
});

import assert from "node:assert/strict";
import { test } from "node:test";
import { LANGUAGES, connectionLabel, languageName, matchLanguage, normalizeLanguage } from "../src/languages.ts";

test("language tags fall back to English and keep a readable name", () => {
  assert.ok(LANGUAGES.length >= 20);
  assert.equal(new Set(LANGUAGES.map((language) => language.code)).size, LANGUAGES.length);
  assert.equal(normalizeLanguage(undefined), "en");
  assert.equal(normalizeLanguage("nope"), "en");
  assert.equal(normalizeLanguage("EN-us"), "en");
  assert.equal(normalizeLanguage("zh-CN"), "zh");
  assert.equal(normalizeLanguage("pt_BR"), "pt");
  assert.equal(matchLanguage("fil"), null);
  assert.equal(languageName("zh"), "Chinese");
  assert.equal(languageName("es"), "Spanish");
  assert.equal(connectionLabel("Canada", null), "Connected with a stranger · Canada");
  assert.equal(connectionLabel("China", "Chinese"), "Connected with a stranger from China · Chinese");
});

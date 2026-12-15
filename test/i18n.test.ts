import assert from "node:assert/strict";
import { test } from "node:test";
import { MESSAGES, UI_LANGUAGES, isRtl, t, uiLanguage, type MessageKey } from "../src/i18n.ts";

const keys = Object.keys(MESSAGES.en) as MessageKey[];

test("every interface language has every English string, including the safety note", () => {
  assert.equal(UI_LANGUAGES.length, 20);
  for (const language of UI_LANGUAGES) {
    for (const key of keys) {
      const value = MESSAGES[language][key];
      assert.equal(typeof value, "string", `${language}.${key}`);
      assert.ok(value.trim().length > 0, `${language}.${key} is empty`);
    }
    assert.match(MESSAGES[language].safety, /\S/);
  }
  assert.equal(MESSAGES.en.safety, "Stay safe: never share personal info like your full name, address, phone number, or social accounts.");
  assert.notEqual(MESSAGES.de.safety, MESSAGES.en.safety);
  assert.notEqual(MESSAGES.ru.safety, MESSAGES.en.safety);
  assert.notEqual(MESSAGES.ar.safety, MESSAGES.en.safety);
  assert.notEqual(MESSAGES.zh.safety, MESSAGES.en.safety);
});

test("missing languages and keys fall back to English", () => {
  assert.equal(uiLanguage("sv"), "en");
  assert.equal(uiLanguage("pt-BR"), "pt");
  assert.equal(uiLanguage("zh-Hans"), "zh");
  assert.equal(t("sv", "start"), MESSAGES.en.start);
  assert.equal(t("fa", "start"), MESSAGES.fa.start);
  assert.equal(t("de", "online", { count: 3 }), "3 online");
  assert.equal(t("es", "removeCountry", { name: "Canada" }), "Quitar Canada");
});

test("Arabic and Persian use right-to-left layout", () => {
  assert.equal(isRtl("ar"), true);
  assert.equal(isRtl("fa"), true);
  assert.equal(isRtl("fa-IR"), true);
  assert.equal(isRtl("en"), false);
  assert.equal(isRtl("he"), false);
});

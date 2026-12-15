import { matchLanguage } from "./languages.ts";

const CYRILLIC = new Set(["ru", "uk"])
const ARABIC_SCRIPT = new Set(["ar", "fa"])

export interface SourceDetection {
  /** Language code to translate from. */
  code: string;
  /** Latin letters are the main script, so the sender's setting may be wrong. */
  latin: boolean;
}

function count(text: string, pattern: RegExp): number {
  return text.match(pattern)?.length ?? 0;
}

function senderOr(sender: string, allowed: Set<string>, fallback: string): string {
  const code = matchLanguage(sender) ?? sender.trim().toLowerCase().split("-")[0] ?? "";
  return allowed.has(code) ? code : fallback;
}

/**
 * Guess the language of a message from its letters.
 * Latin text keeps the sender's setting and is marked so the caller can ask MyMemory to autodetect.
 */
export function detectSourceLanguage(text: string, senderLanguage: string): SourceDetection {
  const rawSender = senderLanguage.trim().toLowerCase().split("-")[0] ?? "";
  const sender = matchLanguage(senderLanguage)
    ?? (CYRILLIC.has(rawSender) || ARABIC_SCRIPT.has(rawSender) ? rawSender : "en");
  const han = count(text, /\p{Script=Han}/gu);
  const kana = count(text, /\p{Script=Hiragana}|\p{Script=Katakana}/gu);
  const hangul = count(text, /\p{Script=Hangul}/gu);
  const cyrillic = count(text, /\p{Script=Cyrillic}/gu);
  const arabic = count(text, /\p{Script=Arabic}/gu);
  const hebrew = count(text, /\p{Script=Hebrew}/gu);
  const thai = count(text, /\p{Script=Thai}/gu);
  const greek = count(text, /\p{Script=Greek}/gu);
  const devanagari = count(text, /\p{Script=Devanagari}/gu);
  const latin = count(text, /\p{Script=Latin}/gu);

  if (hangul > 0 && hangul >= han) return { code: "ko", latin: false };
  if (kana > 0) return { code: "ja", latin: false };
  if (han > 0) return { code: "zh", latin: false };

  const ranked: { code: string; count: number }[] = [
    { code: "cyrillic", count: cyrillic },
    { code: "arabic", count: arabic },
    { code: "he", count: hebrew },
    { code: "th", count: thai },
    { code: "el", count: greek },
    { code: "hi", count: devanagari },
    { code: "latin", count: latin },
  ];
  ranked.sort((a, b) => b.count - a.count);
  const top = ranked[0];
  if (!top || top.count === 0) return { code: sender, latin: false };
  if (top.code === "cyrillic") return { code: senderOr(sender, CYRILLIC, "ru"), latin: false };
  if (top.code === "arabic") return { code: senderOr(sender, ARABIC_SCRIPT, "ar"), latin: false };
  if (top.code === "latin") return { code: sender, latin: true };
  return { code: top.code, latin: false };
}

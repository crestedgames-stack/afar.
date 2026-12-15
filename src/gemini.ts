import { languageName } from "./languages.ts";
import { translationLanguage, type FetchLike } from "./mymemory.ts";

export const DEFAULT_GEMINI_MODEL = "gemini-2.5-flash-lite";
export const GEMINI_TRANSLATE_MAX = 1_000;
export const TRANSLATE_PER_MINUTE = 60;
const GEMINI_TIMEOUT_MS = 8_000;

export function geminiApiKey(env: { GEMINI_API_KEY?: string; GOOGLE_GENERATIVE_AI_API_KEY?: string }): string {
  return env.GEMINI_API_KEY?.trim() || env.GOOGLE_GENERATIVE_AI_API_KEY?.trim() || "";
}

export function geminiModel(env: { GEMINI_MODEL?: string }): string {
  return env.GEMINI_MODEL?.trim() || DEFAULT_GEMINI_MODEL;
}

export function createMinuteLimiter(limit: number, windowMs = 60_000) {
  const hits = new Map<string, number[]>();
  return function allow(key: string, now: number): boolean {
    const recent = (hits.get(key) ?? []).filter((stamp) => now - stamp < windowMs);
    if (recent.length >= limit) {
      hits.set(key, recent);
      return false;
    }
    recent.push(now);
    hits.set(key, recent);
    return true;
  };
}

function prompt(text: string, source: string, target: string): string {
  const from = languageName(source);
  const to = languageName(target);
  return [
    "Translate the message into the target language.",
    "Reply with only the translation.",
    "Do not add quotes, labels, notes, or explanations.",
    "If it is already in the target language, reply with the original text unchanged.",
    `Source language: ${from}`,
    `Target language: ${to}`,
    "Message:",
    text,
  ].join("\n");
}

interface GeminiResponse {
  candidates?: { content?: { parts?: { text?: unknown }[] } }[];
}

export async function translateWithGemini(input: {
  text: string;
  source: string;
  target: string;
  apiKey: string;
  model: string;
  fetchImpl?: FetchLike;
}): Promise<{ text: string; translated: boolean }> {
  const text = input.text;
  const source = translationLanguage(input.source);
  const target = translationLanguage(input.target);
  if (!input.apiKey || !text.trim() || source === target || [...text].length > GEMINI_TRANSLATE_MAX) {
    return { text, translated: false };
  }
  const fetchImpl = input.fetchImpl ?? ((url, init) => fetch(url, init));
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), GEMINI_TIMEOUT_MS);
  try {
    const response = await fetchImpl(
      `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(input.model)}:generateContent`,
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-goog-api-key": input.apiKey,
        },
        body: JSON.stringify({
          contents: [{ role: "user", parts: [{ text: prompt(text, source, target) }] }],
          generationConfig: { temperature: 0, maxOutputTokens: 1024 },
        }),
        signal: controller.signal,
      },
    );
    if (!response.ok) {
      console.warn(`Gemini translation failed: HTTP ${response.status}`);
      return { text, translated: false };
    }
    const body = await response.json() as GeminiResponse;
    let translated = body.candidates?.[0]?.content?.parts?.map((part) => part.text).filter((part) => typeof part === "string").join("") ?? "";
    translated = translated.trim();
    if (
      (translated.startsWith("\"") && translated.endsWith("\""))
      || (translated.startsWith("「") && translated.endsWith("」"))
    ) {
      translated = translated.slice(1, -1).trim();
    }
    if (!translated || translated === text) return { text, translated: false };
    return { text: translated, translated: true };
  } catch (error) {
    const detail = error instanceof Error ? error.message : "request failed";
    console.warn(`Gemini translation failed: ${detail}`);
    return { text, translated: false };
  } finally {
    clearTimeout(timer);
  }
}

import { matchLanguage } from "./languages.ts";

export const TRANSLATE_TIMEOUT_MS = 3_500;
export const TRANSLATE_CACHE_LIMIT = 500;
export const MYMEMORY_ORIGIN = "https://api.mymemory.translated.net";
export const DEFAULT_TRANSLATE_EMAIL = "solarmagnet50@mail.grokbot.com";

const EXTRA_CODES = new Set(["he", "el", "fa"]);

export interface Translation {
  text: string;
  translated: boolean;
  detectedLanguage?: string;
  /** MyMemory quota, HTTP error, warning, or an unchanged result that should try Gemini. */
  fallback?: boolean;
  /** Autodetect was rejected; try the sender's language once. */
  retryWithSender?: boolean;
}

export type FetchLike = (input: string | URL, init?: RequestInit) => Promise<Response>;

export interface MyMemoryTranslator {
  translate(text: string, from: string, to: string, options?: { autodetect?: boolean }): Promise<Translation>;
}

interface MemoryResponse {
  responseData?: { translatedText?: unknown; detectedLanguage?: unknown };
  quotaFinished?: boolean;
  responseStatus?: number | string;
  responseDetails?: unknown;
}

/** A language code for translation. Unknown tags stay as their primary code instead of becoming English. */
export function translationLanguage(input: unknown): string {
  if (typeof input !== "string") return "en";
  const trimmed = input.trim().toLowerCase().replace(/_/g, "-");
  if (!trimmed || trimmed === "autodetect") return "en";
  const matched = matchLanguage(trimmed);
  if (matched) return matched;
  const primary = trimmed.split("-")[0] ?? "";
  if (primary === "zh") return "zh";
  if (EXTRA_CODES.has(primary)) return primary;
  return primary || "en";
}

export function translateContactEmail(value: unknown): string {
  const email = typeof value === "string" ? value.trim() : "";
  return /^[^\s@]+@[^\s@]+$/.test(email) ? email : DEFAULT_TRANSLATE_EMAIL;
}

export class LruCache {
  private readonly entries = new Map<string, string>();
  private readonly limit: number;

  constructor(limit: number) {
    this.limit = limit;
  }

  get(key: string): string | undefined {
    const value = this.entries.get(key);
    if (value === undefined) return undefined;
    this.entries.delete(key);
    this.entries.set(key, value);
    return value;
  }

  set(key: string, value: string) {
    if (this.entries.has(key)) this.entries.delete(key);
    this.entries.set(key, value);
    while (this.entries.size > this.limit) {
      const oldest = this.entries.keys().next().value;
      if (oldest === undefined) break;
      this.entries.delete(oldest);
    }
  }
}

/** Nothing linguistic to translate: blank, punctuation, emoji, or digits only. */
export function needsTranslation(text: string): boolean {
  return /[\p{L}]/u.test(text);
}

export function shouldClientTranslate(input: {
  clientTranslate: boolean;
  autoTranslate: boolean;
  text: string;
  from?: string;
  to?: string;
  translatedText?: string;
}): boolean {
  if (!input.clientTranslate || !input.autoTranslate) return false;
  if (input.translatedText && input.translatedText !== input.text) return false;
  if (!input.from || !input.to) return false;
  if (translationLanguage(input.from) === translationLanguage(input.to)) return false;
  return needsTranslation(input.text);
}

function unchanged(text: string): Translation {
  return { text, translated: false };
}

function myMemoryCode(code: string): string {
  const language = translationLanguage(code);
  return language === "zh" ? "zh-CN" : language;
}

function detectedLanguage(body: MemoryResponse | null): string | undefined {
  const raw = body?.responseData?.detectedLanguage;
  if (typeof raw !== "string" || !raw.trim()) return undefined;
  return translationLanguage(raw);
}

function cacheKey(from: string, to: string, text: string): string {
  return `${from}:${to}:${text}`;
}

async function readJson(response: Response): Promise<unknown> {
  try {
    return await response.json();
  } catch {
    return null;
  }
}

export function createMyMemoryTranslator(options: {
  fetchImpl?: FetchLike;
  timeoutMs?: number;
  cacheLimit?: number;
  contactEmail?: string | (() => string);
} = {}): MyMemoryTranslator {
  const fetchImpl = options.fetchImpl ?? ((input, init) => fetch(input, init));
  const timeoutMs = options.timeoutMs ?? TRANSLATE_TIMEOUT_MS;
  const cache = new LruCache(options.cacheLimit ?? TRANSLATE_CACHE_LIMIT);
  const email = () => {
    const value = typeof options.contactEmail === "function" ? options.contactEmail() : options.contactEmail;
    return translateContactEmail(value);
  };

  async function request(url: string): Promise<Response> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      return await fetchImpl(url, { signal: controller.signal });
    } finally {
      clearTimeout(timer);
    }
  }

  return {
    async translate(text, from, to, call) {
      const target = translationLanguage(to);
      const autodetect = call?.autodetect === true;
      const source = translationLanguage(from);
      if (!needsTranslation(text)) return unchanged(text);
      if (!autodetect && source === target) return unchanged(text);
      const key = cacheKey(autodetect ? "auto" : source, target, text);
      const cached = cache.get(key);
      if (cached !== undefined) {
        try {
          const stored = JSON.parse(cached) as { text?: unknown; detected?: unknown };
          if (typeof stored.text === "string") {
            return {
              text: stored.text,
              translated: true,
              ...(typeof stored.detected === "string" && stored.detected ? { detectedLanguage: stored.detected } : {}),
            };
          }
        } catch {
          return { text: cached, translated: true };
        }
      }
      try {
        const params = new URLSearchParams({
          q: text,
          langpair: `${autodetect ? "Autodetect" : myMemoryCode(source)}|${myMemoryCode(target)}`,
          de: email(),
        });
        const response = await request(`${MYMEMORY_ORIGIN}/get?${params.toString()}`);
        const body = await readJson(response) as MemoryResponse | null;
        const detected = detectedLanguage(body);
        const details = typeof body?.responseDetails === "string" ? body.responseDetails : "";
        const preview = typeof body?.responseData?.translatedText === "string" ? body.responseData.translatedText : "";
        if (/DISTINCT LANGUAGES/i.test(`${details} ${preview}`)) {
          return { text, translated: false, ...(detected ? { detectedLanguage: detected } : {}) };
        }
        if (/INVALID SOURCE LANGUAGE/i.test(`${details} ${preview}`)) {
          return { text, translated: false, retryWithSender: true };
        }
        const status = Number(body?.responseStatus ?? response.status);
        const warning = /MYMEMORY WARNING/i.test(details)
          || /MYMEMORY WARNING/i.test(preview)
          || /USED ALL AVAILABLE|QUERY LENGTH|LIMIT/i.test(details);
        if (!response.ok || !body || body.quotaFinished || warning || (Number.isFinite(status) && status >= 400)) {
          return { text, translated: false, fallback: true, ...(detected ? { detectedLanguage: detected } : {}) };
        }
        const translated = body.responseData?.translatedText;
        if (typeof translated !== "string" || !translated.trim()) {
          return { text, translated: false, fallback: true, ...(detected ? { detectedLanguage: detected } : {}) };
        }
        if (translated === text) {
          if (detected && detected === target) return { text, translated: false, detectedLanguage: detected };
          return { text, translated: false, fallback: true, ...(detected ? { detectedLanguage: detected } : {}) };
        }
        cache.set(key, JSON.stringify({ text: translated, detected: detected ?? "" }));
        return { text: translated, translated: true, ...(detected ? { detectedLanguage: detected } : {}) };
      } catch {
        return { text, translated: false, fallback: true };
      }
    },
  };
}

import { normalizeLanguage, type LanguageCode } from "./languages.ts";

export const TRANSLATE_TIMEOUT_MS = 3_500;
export const TRANSLATE_CACHE_LIMIT = 500;

export interface Translation {
  text: string;
  translated: boolean;
}

export type FetchLike = (input: string | URL, init?: RequestInit) => Promise<Response>;

export interface Translator {
  translate(text: string, from: string, to: string): Promise<Translation>;
}

export interface TranslatorOptions {
  deeplApiKey?: string;
  myMemoryEmail?: string;
  fetchImpl?: FetchLike;
  timeoutMs?: number;
  cacheLimit?: number;
}

interface MemoryResponse {
  responseData?: { translatedText?: unknown };
  quotaFinished?: boolean;
  responseStatus?: number | string;
  responseDetails?: unknown;
}

interface DeepLResponse {
  translations?: { text?: unknown }[];
}

class LruCache {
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

function unchanged(text: string): Translation {
  return { text, translated: false };
}

function myMemoryCode(code: LanguageCode): string {
  return code === "zh" ? "zh-CN" : code;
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

export function createTranslator(options: TranslatorOptions = {}): Translator {
  const fetchImpl = options.fetchImpl ?? ((input, init) => fetch(input, init));
  const timeoutMs = options.timeoutMs ?? TRANSLATE_TIMEOUT_MS;
  const cache = new LruCache(options.cacheLimit ?? TRANSLATE_CACHE_LIMIT);
  const deeplKey = options.deeplApiKey?.trim() || "";
  const email = options.myMemoryEmail?.trim() || "";

  async function request(url: string, init?: RequestInit): Promise<Response> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      return await fetchImpl(url, { ...init, signal: controller.signal });
    } finally {
      clearTimeout(timer);
    }
  }

  async function fromDeepL(text: string, from: LanguageCode, to: LanguageCode): Promise<string | null> {
    const response = await request("https://api-free.deepl.com/v2/translate", {
      method: "POST",
      headers: {
        Authorization: `DeepL-Auth-Key ${deeplKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        text: [text],
        source_lang: from.toUpperCase(),
        target_lang: to.toUpperCase(),
      }),
    });
    if (!response.ok) return null;
    const body = await readJson(response) as DeepLResponse | null;
    const translated = body?.translations?.[0]?.text;
    if (typeof translated !== "string") return null;
    return translated;
  }

  async function fromMyMemory(text: string, from: LanguageCode, to: LanguageCode): Promise<string | null> {
    const params = new URLSearchParams({
      q: text,
      langpair: `${myMemoryCode(from)}|${myMemoryCode(to)}`,
    });
    if (email) params.set("de", email);
    const response = await request(`https://api.mymemory.translated.net/get?${params.toString()}`);
    if (!response.ok) return null;
    const body = await readJson(response) as MemoryResponse | null;
    if (!body || body.quotaFinished) return null;
    const status = Number(body.responseStatus ?? 200);
    if (Number.isFinite(status) && status >= 400) return null;
    const translated = body.responseData?.translatedText;
    if (typeof translated !== "string") return null;
    if (/MYMEMORY WARNING/i.test(translated)) return null;
    if (typeof body.responseDetails === "string" && /MYMEMORY WARNING/i.test(body.responseDetails)) return null;
    return translated;
  }

  return {
    async translate(text, from, to) {
      const source = normalizeLanguage(from);
      const target = normalizeLanguage(to);
      if (source === target || !needsTranslation(text)) return unchanged(text);
      const key = cacheKey(source, target, text);
      const cached = cache.get(key);
      if (cached !== undefined) return { text: cached, translated: true };
      try {
        const translated = deeplKey
          ? await fromDeepL(text, source, target)
          : await fromMyMemory(text, source, target);
        if (!translated || !translated.trim() || translated === text) return unchanged(text);
        cache.set(key, translated);
        return { text: translated, translated: true };
      } catch {
        return unchanged(text);
      }
    },
  };
}

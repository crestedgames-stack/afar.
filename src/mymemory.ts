import { normalizeLanguage, type LanguageCode } from "./languages.ts";

export const TRANSLATE_TIMEOUT_MS = 3_500;
export const TRANSLATE_CACHE_LIMIT = 500;
export const MYMEMORY_ORIGIN = "https://api.mymemory.translated.net";

export interface Translation {
  text: string;
  translated: boolean;
}

export type FetchLike = (input: string | URL, init?: RequestInit) => Promise<Response>;

export interface MyMemoryTranslator {
  translate(text: string, from: string, to: string): Promise<Translation>;
}

interface MemoryResponse {
  responseData?: { translatedText?: unknown };
  quotaFinished?: boolean;
  responseStatus?: number | string;
  responseDetails?: unknown;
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
  if (normalizeLanguage(input.from) === normalizeLanguage(input.to)) return false;
  return needsTranslation(input.text);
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

export function createMyMemoryTranslator(options: {
  fetchImpl?: FetchLike;
  timeoutMs?: number;
  cacheLimit?: number;
} = {}): MyMemoryTranslator {
  const fetchImpl = options.fetchImpl ?? ((input, init) => fetch(input, init));
  const timeoutMs = options.timeoutMs ?? TRANSLATE_TIMEOUT_MS;
  const cache = new LruCache(options.cacheLimit ?? TRANSLATE_CACHE_LIMIT);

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
    async translate(text, from, to) {
      const source = normalizeLanguage(from);
      const target = normalizeLanguage(to);
      if (source === target || !needsTranslation(text)) return unchanged(text);
      const key = cacheKey(source, target, text);
      const cached = cache.get(key);
      if (cached !== undefined) return { text: cached, translated: true };
      try {
        const params = new URLSearchParams({
          q: text,
          langpair: `${myMemoryCode(source)}|${myMemoryCode(target)}`,
        });
        const response = await request(`${MYMEMORY_ORIGIN}/get?${params.toString()}`);
        if (!response.ok) return unchanged(text);
        const body = await readJson(response) as MemoryResponse | null;
        if (!body || body.quotaFinished) return unchanged(text);
        const status = Number(body.responseStatus ?? 200);
        if (Number.isFinite(status) && status >= 400) return unchanged(text);
        const translated = body.responseData?.translatedText;
        if (typeof translated !== "string" || !translated.trim()) return unchanged(text);
        if (/MYMEMORY WARNING/i.test(translated)) return unchanged(text);
        if (typeof body.responseDetails === "string" && /MYMEMORY WARNING/i.test(body.responseDetails)) {
          return unchanged(text);
        }
        if (translated === text) return unchanged(text);
        cache.set(key, translated);
        return { text: translated, translated: true };
      } catch {
        return unchanged(text);
      }
    },
  };
}

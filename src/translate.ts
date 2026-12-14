import {
  LruCache,
  needsTranslation,
  TRANSLATE_CACHE_LIMIT,
  TRANSLATE_TIMEOUT_MS,
  type FetchLike,
  type Translation,
} from "./mymemory.ts";
import { normalizeLanguage, type LanguageCode } from "./languages.ts";

export { needsTranslation, TRANSLATE_CACHE_LIMIT, TRANSLATE_TIMEOUT_MS };
export type { FetchLike, Translation };

export interface Translator {
  /** When true, the browser translates and the server must not call out. */
  readonly clientTranslate: boolean;
  translate(text: string, from: string, to: string): Promise<Translation>;
}

export interface TranslatorOptions {
  deeplApiKey?: string;
  fetchImpl?: FetchLike;
  timeoutMs?: number;
  cacheLimit?: number;
}

interface DeepLResponse {
  translations?: { text?: unknown }[];
}

function unchanged(text: string): Translation {
  return { text, translated: false };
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

function warnDeepL(detail: string) {
  console.warn(`DeepL translation failed: ${detail}`);
}

export function createTranslator(options: TranslatorOptions = {}): Translator {
  const deeplKey = options.deeplApiKey?.trim() || "";
  if (!deeplKey) {
    return {
      clientTranslate: true,
      translate(text: string) {
        return Promise.resolve(unchanged(text));
      },
    };
  }

  const fetchImpl = options.fetchImpl ?? ((input, init) => fetch(input, init));
  const timeoutMs = options.timeoutMs ?? TRANSLATE_TIMEOUT_MS;
  const cache = new LruCache(options.cacheLimit ?? TRANSLATE_CACHE_LIMIT);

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
    if (!response.ok) {
      warnDeepL(`HTTP ${response.status}`);
      return null;
    }
    const body = await readJson(response) as DeepLResponse | null;
    const translated = body?.translations?.[0]?.text;
    if (typeof translated !== "string" || !translated.trim()) {
      warnDeepL("unexpected response");
      return null;
    }
    return translated;
  }

  return {
    clientTranslate: false,
    async translate(text, from, to) {
      const source = normalizeLanguage(from);
      const target = normalizeLanguage(to);
      if (source === target || !needsTranslation(text)) return unchanged(text);
      const key = cacheKey(source, target, text);
      const cached = cache.get(key);
      if (cached !== undefined) return { text: cached, translated: true };
      try {
        const translated = await fromDeepL(text, source, target);
        if (!translated || translated === text) return unchanged(text);
        cache.set(key, translated);
        return { text: translated, translated: true };
      } catch (error) {
        const detail = error instanceof Error ? error.message : "request failed";
        warnDeepL(detail);
        return unchanged(text);
      }
    },
  };
}

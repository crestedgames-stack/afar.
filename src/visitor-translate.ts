import { detectSourceLanguage } from "./detect.ts";
import {
  needsTranslation,
  translationLanguage,
  type MyMemoryTranslator,
  type Translation,
} from "./mymemory.ts";

export interface VisitorTranslation {
  text: string;
  translated: boolean;
  sourceLanguage: string;
}

async function finish(
  result: Translation,
  source: string,
  target: string,
  text: string,
  fallback?: (text: string, source: string, target: string) => Promise<Translation | null>,
): Promise<VisitorTranslation> {
  const sourceLanguage = result.detectedLanguage && result.detectedLanguage !== target ? result.detectedLanguage : source;
  if (result.translated && result.text !== text) {
    return { text: result.text, translated: true, sourceLanguage };
  }
  if (result.fallback && source !== target && fallback) {
    try {
      const next = await fallback(text, source, target);
      if (next?.translated && next.text && next.text !== text) {
        return { text: next.text, translated: true, sourceLanguage: source };
      }
    } catch {
      /* The original text stays. */
    }
  }
  return { text, translated: false, sourceLanguage: result.detectedLanguage === target ? target : source };
}

/**
 * Translate one incoming message. Non-Latin text uses script detection.
 * Latin text asks MyMemory to autodetect, then the sender's language, then the server fallback.
 */
export async function translateVisitorText(input: {
  text: string;
  senderLanguage: string;
  targetLanguage: string;
  memory: MyMemoryTranslator;
  fallback?: (text: string, source: string, target: string) => Promise<Translation | null>;
}): Promise<VisitorTranslation> {
  const sender = translationLanguage(input.senderLanguage);
  const target = translationLanguage(input.targetLanguage);
  const detected = detectSourceLanguage(input.text, sender);
  if (!needsTranslation(input.text)) {
    return { text: input.text, translated: false, sourceLanguage: detected.code };
  }
  if (!detected.latin) {
    if (detected.code === target) {
      return { text: input.text, translated: false, sourceLanguage: detected.code };
    }
    const result = await input.memory.translate(input.text, detected.code, target);
    return finish(result, detected.code, target, input.text, input.fallback);
  }
  const auto = await input.memory.translate(input.text, sender, target, { autodetect: true });
  if (auto.translated && auto.text !== input.text) {
    const sourceLanguage = auto.detectedLanguage && auto.detectedLanguage !== target ? auto.detectedLanguage : sender;
    return { text: auto.text, translated: true, sourceLanguage };
  }
  if (auto.retryWithSender && sender !== target) {
    const retry = await input.memory.translate(input.text, sender, target);
    return finish(retry, auto.detectedLanguage || sender, target, input.text, input.fallback);
  }
  if (!auto.fallback) {
    return {
      text: input.text,
      translated: false,
      sourceLanguage: auto.detectedLanguage === target ? target : (auto.detectedLanguage || sender),
    };
  }
  const source = auto.detectedLanguage && auto.detectedLanguage !== target ? auto.detectedLanguage : sender;
  if (source === target) return { text: input.text, translated: false, sourceLanguage: target };
  return finish({ ...auto, fallback: true }, source, target, input.text, input.fallback);
}

export const LANGUAGES = [
  { code: "en", label: "English" },
  { code: "es", label: "Spanish" },
  { code: "zh", label: "Chinese" },
  { code: "ja", label: "Japanese" },
  { code: "ko", label: "Korean" },
  { code: "fr", label: "French" },
  { code: "de", label: "German" },
  { code: "pt", label: "Portuguese" },
  { code: "it", label: "Italian" },
  { code: "ru", label: "Russian" },
  { code: "ar", label: "Arabic" },
  { code: "fa", label: "Persian" },
  { code: "hi", label: "Hindi" },
  { code: "nl", label: "Dutch" },
  { code: "pl", label: "Polish" },
  { code: "tr", label: "Turkish" },
  { code: "vi", label: "Vietnamese" },
  { code: "th", label: "Thai" },
  { code: "id", label: "Indonesian" },
  { code: "sv", label: "Swedish" },
  { code: "uk", label: "Ukrainian" },
] as const;

export type LanguageCode = (typeof LANGUAGES)[number]["code"];

const CODES = new Set<string>(LANGUAGES.map((language) => language.code));

/** A supported language code, or null when the tag is not one we translate. */
export function matchLanguage(input: unknown): LanguageCode | null {
  if (typeof input !== "string") return null;
  const trimmed = input.trim().toLowerCase().replace(/_/g, "-");
  if (!trimmed) return null;
  if (CODES.has(trimmed)) return trimmed as LanguageCode;
  const primary = trimmed.split("-")[0] ?? "";
  if (CODES.has(primary)) return primary as LanguageCode;
  return null;
}

export function normalizeLanguage(input: unknown): LanguageCode {
  return matchLanguage(input) ?? "en";
}

const EXTRA_NAMES: Record<string, string> = {
  he: "Hebrew",
  el: "Greek",
};

export function languageName(code: string): string {
  return LANGUAGES.find((language) => language.code === code)?.label ?? EXTRA_NAMES[code] ?? code;
}

/** Same-language chats keep the original country line. A different language is named beside the country. */
export function connectionLabel(country: string, otherLanguage: string | null): string {
  if (otherLanguage) return `Connected with a stranger from ${country} · ${otherLanguage}`;
  return `Connected with a stranger · ${country}`;
}

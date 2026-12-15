export const MESSAGE_MAX = 500;
export const NOTE_MAX = 280;
export const RATE_LIMIT = 8;
export const RATE_WINDOW_MS = 10_000;
export const TYPING_IDLE_MS = 3_000;
export const REPORTS_PER_HOUR = 8;
export const BAN_MS = 24 * 60 * 60 * 1000;
export const PERMANENT_BAN_MS = 999 * 24 * 60 * 60 * 1000;
export const TRANSCRIPT_MAX = 200;
export const QUESTION_COOLDOWN_MS = 3_000;

export const REPORT_REASONS = [
  { id: "spam", label: "Spam" },
  { id: "harassment", label: "Harassment" },
  { id: "inappropriate", label: "Inappropriate content" },
  { id: "other", label: "Other" },
] as const;

export type ReportReason = (typeof REPORT_REASONS)[number]["id"];

export type IcebreakerLabel = "Icebreaker" | "New question";

export interface TranscriptLine {
  from: "reporter" | "stranger" | "icebreaker";
  text: string;
  at: string;
  translatedText?: string;
  sourceLanguage?: string;
  targetLanguage?: string;
}

export function transcriptSpeaker(from: string): string {
  if (from === "reporter") return "Reporter";
  if (from === "icebreaker") return "Icebreaker";
  return "Stranger";
}

export interface ReportInput {
  reporterCountry: string;
  reporterCountryName: string;
  reportedCountry: string;
  reportedCountryName: string;
  reason: ReportReason;
  note: string;
  transcript: TranscriptLine[];
  reporterIpHash: string;
  reportedIpHash: string;
  reportedIp: string;
}

export interface ReportRecord extends ReportInput {
  id: string;
  createdAt: string;
  status: "open" | "resolved";
  resolvedAt: string | null;
}

export type EndReason = "partner" | "you" | "report";

export type ServerMessage =
  | { type: "hello"; session: string; translateEmail: string }
  | { type: "online"; count: number }
  | { type: "system"; text: string }
  | {
      type: "status";
      state: "idle" | "searching" | "connected" | "ended";
      country?: string;
      countryName?: string;
      language?: string;
      languageName?: string;
      endReason?: EndReason;
      /** False when the server translates with DeepL. True when the browser should. */
      clientTranslate?: boolean;
    }
  | {
      type: "chat";
      text: string;
      originalText?: string;
      translatedText?: string;
      sourceLanguage?: string;
      targetLanguage?: string;
      clientTranslate?: boolean;
    }
  | {
      type: "icebreaker";
      text: string;
      label: IcebreakerLabel;
      translatedText?: string;
      sourceLanguage?: string;
      targetLanguage?: string;
      clientTranslate?: boolean;
    }
  | { type: "typing"; active: boolean }
  | { type: "report_received" }
  | { type: "error"; code: string; text: string }
  | { type: "banned"; text: string };

export type ClientMessage =
  | { type: "join"; country: string; preferredCountries?: string[]; language?: string; autoTranslate?: boolean }
  | { type: "message"; text: string }
  | { type: "typing"; active: boolean }
  | { type: "skip" }
  | { type: "next" }
  | { type: "leave" }
  | { type: "report"; reason?: string; note?: string }
  | { type: "next_question" }
  | { type: "auto_translate"; enabled: boolean };

export function isReportReason(value: unknown): value is ReportReason {
  return REPORT_REASONS.some((reason) => reason.id === value);
}

export function reasonLabel(reason: ReportReason): string {
  return REPORT_REASONS.find((item) => item.id === reason)?.label ?? reason;
}

export type SanitizeResult =
  | { ok: true; text: string }
  | { ok: false; reason: "type" | "empty" | "long" };

/** Plain text only. Strips control characters and enforces a code-point cap. */
export function sanitizeText(input: unknown, max: number, collapseNewlines: boolean): SanitizeResult {
  if (typeof input !== "string") return { ok: false, reason: "type" };
  let text = input.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, "");
  text = collapseNewlines ? text.replace(/\s+/g, " ").trim() : text.replace(/\r\n/g, "\n").trim();
  if (!text) return { ok: false, reason: "empty" };
  if ([...text].length > max) return { ok: false, reason: "long" };
  return { ok: true, text };
}

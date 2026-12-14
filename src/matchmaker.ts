import { randomUUID } from "node:crypto";
import { connectionLabel, languageName, normalizeLanguage } from "./languages.ts";
import { pickIcebreaker } from "./questions.ts";
import {
  MESSAGE_MAX,
  NOTE_MAX,
  QUESTION_COOLDOWN_MS,
  RATE_LIMIT,
  RATE_WINDOW_MS,
  REPORTS_PER_HOUR,
  TRANSCRIPT_MAX,
  TYPING_IDLE_MS,
  isReportReason,
  sanitizeText,
  type IcebreakerLabel,
  type ReportInput,
  type ServerMessage,
  type TranscriptLine,
} from "./protocol.ts";
import { countryName, isSelectable, normalizeCountryCodes } from "./countries.ts";

export interface ConnectInput {
  id: string;
  ip: string;
  ipHash: string;
}

interface DeliveredTranslation {
  text: string;
  sourceLanguage: string;
  targetLanguage: string;
}

interface SessionMessage {
  fromId: string;
  kind: "chat" | "icebreaker";
  text: string;
  at: string;
  translations: Record<string, DeliveredTranslation>;
}

interface Session {
  id: string;
  countries: Record<string, string>;
  languages: Record<string, string>;
  autoTranslate: Record<string, boolean>;
  a: string;
  b: string;
  ips: Record<string, { ip: string; ipHash: string }>;
  messages: SessionMessage[];
  reportedBy: Set<string>;
  usedQuestions: Set<string>;
  lastQuestion: string | null;
  questionReadyAt: number;
  tail: Promise<void>;
}

interface User {
  id: string;
  ip: string;
  ipHash: string;
  send: (message: ServerMessage) => void;
  country: string | null;
  preferredCountries: string[];
  language: string;
  autoTranslate: boolean;
  searching: boolean;
  session: Session | null;
  held: Session | null;
  sentAt: number[];
  typing: boolean;
  typingTimer: ReturnType<typeof setTimeout> | null;
}

export interface MatchmakerOptions {
  now?: () => number;
  typingIdleMs?: number;
  rateLimit?: number;
  rateWindowMs?: number;
  reportsPerIpPerHour?: number;
  isBanned?: (ip: string) => boolean;
  onReport?: (report: ReportInput) => Promise<void>;
  random?: () => number;
  questionCooldownMs?: number;
  translate?: (text: string, from: string, to: string) => Promise<{ text: string; translated: boolean }>;
  /** Relay source and target languages so the browser can call MyMemory. */
  clientTranslate?: boolean;
}

const BANNED_TEXT = "You can't connect right now. Try again later.";
const LOOKING_TEXT = "Looking for a stranger…";

function sameCountryList(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  const seen = new Set(a);
  return b.every((code) => seen.has(code));
}

function mutuallyCompatible(a: User, b: User): boolean {
  if (!a.country || !b.country) return false;
  const aAccepts = a.preferredCountries.length === 0 || a.preferredCountries.includes(b.country);
  const bAccepts = b.preferredCountries.length === 0 || b.preferredCountries.includes(a.country);
  return aAccepts && bAccepts;
}

export class Matchmaker {
  private readonly users = new Map<string, User>();
  private queue: string[] = [];
  private readonly reportLog = new Map<string, number[]>();
  private readonly now: () => number;
  private readonly typingIdleMs: number;
  private readonly rateLimit: number;
  private readonly rateWindowMs: number;
  private readonly reportsPerIpPerHour: number;
  private readonly isBanned: (ip: string) => boolean;
  private readonly onReport?: (report: ReportInput) => Promise<void>;
  private readonly random: () => number;
  private readonly questionCooldownMs: number;
  private readonly translate?: (text: string, from: string, to: string) => Promise<{ text: string; translated: boolean }>;
  private readonly clientTranslate: boolean;

  constructor(options: MatchmakerOptions = {}) {
    this.now = options.now ?? (() => Date.now());
    this.typingIdleMs = options.typingIdleMs ?? TYPING_IDLE_MS;
    this.rateLimit = options.rateLimit ?? RATE_LIMIT;
    this.rateWindowMs = options.rateWindowMs ?? RATE_WINDOW_MS;
    this.reportsPerIpPerHour = options.reportsPerIpPerHour ?? REPORTS_PER_HOUR;
    this.isBanned = options.isBanned ?? (() => false);
    this.onReport = options.onReport;
    this.random = options.random ?? Math.random;
    this.questionCooldownMs = options.questionCooldownMs ?? QUESTION_COOLDOWN_MS;
    this.translate = options.translate;
    this.clientTranslate = options.clientTranslate === true;
  }

  connect(input: ConnectInput, send: (message: ServerMessage) => void): { banned: boolean } {
    if (this.isBanned(input.ip)) {
      this.safeSend(send, { type: "banned", text: BANNED_TEXT });
      return { banned: true };
    }
    if (this.users.has(input.id)) this.disconnect(input.id);
    this.users.set(input.id, {
      id: input.id,
      ip: input.ip,
      ipHash: input.ipHash,
      send,
      country: null,
      preferredCountries: [],
      language: "en",
      autoTranslate: true,
      searching: false,
      session: null,
      held: null,
      sentAt: [],
      typing: false,
      typingTimer: null,
    });
    return { banned: false };
  }

  disconnect(id: string) {
    const user = this.users.get(id);
    if (!user) return;
    const session = user.session;
    const partner = session ? this.other(user) : undefined;
    this.silence(user);
    if (partner) this.silence(partner);
    this.dequeue(user);
    if (session && partner && partner.session?.id === session.id) {
      partner.session = null;
      partner.searching = false;
      partner.held = session;
      this.status(partner, "ended", this.partnerCountry(session, partner.id), "partner");
      this.emit(partner, { type: "system", text: "Stranger disconnected" });
    }
    user.session = null;
    user.held = null;
    this.users.delete(id);
  }

  kickBanned(id: string) {
    const user = this.users.get(id);
    if (!user) return;
    const session = user.session;
    const partner = session ? this.other(user) : undefined;
    this.silence(user);
    if (partner) this.silence(partner);
    this.dequeue(user);
    if (session && partner && partner.session?.id === session.id) {
      partner.session = null;
      partner.searching = false;
      partner.held = session;
      this.status(partner, "ended", this.partnerCountry(session, partner.id), "partner");
      this.emit(partner, { type: "system", text: "Stranger disconnected" });
    }
    this.emit(user, { type: "banned", text: BANNED_TEXT });
    user.session = null;
    user.held = null;
    this.users.delete(id);
  }

  idsForIp(ip: string): string[] {
    const ids: string[] = [];
    for (const user of this.users.values()) {
      if (user.ip === ip) ids.push(user.id);
    }
    return ids;
  }

  join(id: string, country: unknown, preferredCountries?: unknown, language?: unknown, autoTranslate?: unknown) {
    const user = this.users.get(id);
    if (!user || user.session) return;
    if (typeof country !== "string" || !isSelectable(country)) {
      this.emit(user, { type: "error", code: "country", text: "Choose a country from the list." });
      return;
    }
    const nextPreferred = normalizeCountryCodes(preferredCountries);
    const nextLanguage = normalizeLanguage(language);
    const nextAuto = autoTranslate !== false;
    if (
      user.searching
      && user.country === country
      && sameCountryList(user.preferredCountries, nextPreferred)
      && user.language === nextLanguage
      && user.autoTranslate === nextAuto
    ) return;
    this.dequeue(user);
    user.country = country;
    user.preferredCountries = nextPreferred;
    user.language = nextLanguage;
    user.autoTranslate = nextAuto;
    this.beginSearch(user, []);
  }

  leave(id: string) {
    const user = this.users.get(id);
    if (!user || user.session) return;
    this.dequeue(user);
    user.held = null;
    this.emit(user, { type: "status", state: "idle", clientTranslate: this.clientTranslate });
  }

  next(id: string) {
    const user = this.users.get(id);
    if (!user || user.session || !user.country) return;
    this.beginSearch(user, []);
  }

  skip(id: string) {
    const user = this.users.get(id);
    if (!user?.session) return;
    const session = user.session;
    const partner = this.other(user);
    this.silence(user);
    if (partner) this.silence(partner);
    this.detach(session);
    if (partner && this.users.has(partner.id)) {
      this.status(partner, "ended", this.partnerCountry(session, partner.id), "partner");
      this.emit(partner, { type: "system", text: "Stranger disconnected" });
    }
    this.beginSearch(user, ["You disconnected"]);
  }

  message(id: string, text: unknown) {
    const user = this.users.get(id);
    if (!user?.session) return;
    const cleaned = sanitizeText(text, MESSAGE_MAX, true);
    if (!cleaned.ok) {
      if (cleaned.reason === "long") {
        this.emit(user, { type: "error", code: "too_long", text: "Message is too long." });
      }
      return;
    }
    const partner = this.other(user);
    if (!partner) return;
    const now = this.now();
    user.sentAt = user.sentAt.filter((stamp) => now - stamp < this.rateWindowMs);
    if (user.sentAt.length >= this.rateLimit) {
      this.emit(user, {
        type: "error",
        code: "rate_limit",
        text: "You're sending messages too quickly.",
      });
      return;
    }
    user.sentAt.push(now);
    this.silence(user);
    const session = user.session;
    const fromLang = session.languages[user.id] ?? "en";
    const toLang = session.languages[partner.id] ?? "en";
    const body = cleaned.text;
    const partnerId = partner.id;
    if (this.clientTranslate) {
      this.recordChat(session, user.id, partnerId, body, undefined, {
        sourceLanguage: fromLang,
        targetLanguage: toLang,
        clientTranslate: session.autoTranslate[partnerId] !== false && fromLang !== toLang,
      });
      return;
    }
    if (!this.translate || fromLang === toLang || session.autoTranslate[partnerId] === false) {
      this.recordChat(session, user.id, partnerId, body);
      return;
    }
    const snapshot = session.id;
    this.enqueue(session, async () => {
      const still = this.users.get(partnerId);
      if (!still || still.session?.id !== snapshot) return;
      const target = session.languages[partnerId] ?? toLang;
      let translation: DeliveredTranslation | undefined;
      if (session.autoTranslate[partnerId] !== false && fromLang !== target && this.translate) {
        try {
          const result = await this.translate(body, fromLang, target);
          if (result.translated && result.text.trim() && result.text !== body) {
            translation = { text: result.text, sourceLanguage: fromLang, targetLanguage: target };
          }
        } catch {
          translation = undefined;
        }
      }
      const current = this.users.get(partnerId);
      if (!current || current.session?.id !== snapshot) return;
      this.recordChat(session, user.id, partnerId, body, translation);
    });
  }

  nextQuestion(id: string) {
    const session = this.users.get(id)?.session;
    if (!session) return;
    if (this.now() < session.questionReadyAt) return;
    this.beginQuestion(session, "New question");
  }

  setAutoTranslate(id: string, enabled: boolean) {
    const user = this.users.get(id);
    if (!user) return;
    user.autoTranslate = enabled;
    if (user.session) user.session.autoTranslate[user.id] = enabled;
  }

  /** Resolves when in-flight translations for current rooms have been delivered. */
  async idle(): Promise<void> {
    const seen = new Set<Session>();
    for (const user of this.users.values()) {
      if (user.session) seen.add(user.session);
      if (user.held) seen.add(user.held);
    }
    await Promise.all([...seen].map((session) => this.drain(session)));
  }

  typing(id: string, active: boolean) {
    const user = this.users.get(id);
    if (!user?.session) return;
    const partner = this.other(user);
    if (!partner) return;
    if (user.typingTimer) {
      clearTimeout(user.typingTimer);
      user.typingTimer = null;
    }
    if (!active) {
      if (user.typing) {
        user.typing = false;
        this.emit(partner, { type: "typing", active: false });
      }
      return;
    }
    if (!user.typing) {
      user.typing = true;
      this.emit(partner, { type: "typing", active: true });
    }
    user.typingTimer = setTimeout(() => {
      user.typingTimer = null;
      if (!user.typing) return;
      user.typing = false;
      const still = this.other(user);
      if (still) this.emit(still, { type: "typing", active: false });
    }, this.typingIdleMs);
  }

  async report(id: string, reason: unknown, note: unknown): Promise<void> {
    const user = this.users.get(id);
    if (!user) return;
    const session = user.session ?? user.held;
    if (!session) {
      this.emit(user, { type: "error", code: "no_session", text: "There's no chat to report." });
      return;
    }
    if (session.reportedBy.has(user.id)) {
      this.emit(user, { type: "error", code: "already_reported", text: "You already reported this chat." });
      return;
    }
    if (!isReportReason(reason)) {
      this.emit(user, { type: "error", code: "bad_reason", text: "Choose a reason." });
      return;
    }
    let noteText = "";
    if (note !== undefined && note !== null && note !== "") {
      const cleaned = sanitizeText(note, NOTE_MAX, true);
      if (!cleaned.ok && cleaned.reason === "long") {
        this.emit(user, { type: "error", code: "note", text: "That note is too long." });
        return;
      }
      if (!cleaned.ok && cleaned.reason === "type") {
        this.emit(user, { type: "error", code: "note", text: "That note can't be saved." });
        return;
      }
      if (cleaned.ok) noteText = cleaned.text;
    }
    if (!this.allowReport(user.ip)) {
      this.emit(user, {
        type: "error",
        code: "report_limit",
        text: "You've sent several reports. Try again later.",
      });
      return;
    }
    const partnerId = session.a === user.id ? session.b : session.a;
    const reported = session.ips[partnerId];
    const self = session.ips[user.id];
    if (!reported || !self || !this.onReport) {
      this.emit(user, { type: "error", code: "report_failed", text: "Couldn't save the report. Try again." });
      return;
    }
    const reporterCountry = session.countries[user.id] ?? "";
    const reportedCountry = session.countries[partnerId] ?? "";
    if (!reporterCountry || !reportedCountry) {
      this.emit(user, { type: "error", code: "report_failed", text: "Couldn't save the report. Try again." });
      return;
    }
    await this.drain(session);
    if (session.reportedBy.has(user.id)) {
      this.emit(user, { type: "error", code: "already_reported", text: "You already reported this chat." });
      return;
    }
    const input: ReportInput = {
      reporterCountry,
      reporterCountryName: countryName(reporterCountry),
      reportedCountry,
      reportedCountryName: countryName(reportedCountry),
      reason,
      note: noteText,
      transcript: this.transcriptFor(session, user.id),
      reporterIpHash: self.ipHash,
      reportedIpHash: reported.ipHash,
      reportedIp: reported.ip,
    };
    const wasActive = user.session?.id === session.id;
    session.reportedBy.add(user.id);
    try {
      await this.onReport(input);
    } catch {
      session.reportedBy.delete(user.id);
      const current = this.users.get(id);
      if (current) {
        this.emit(current, { type: "error", code: "report_failed", text: "Couldn't save the report. Try again." });
      }
      return;
    }
    this.markReport(user.ip);
    const current = this.users.get(id);
    if (!current) return;
    if (wasActive && current.session?.id === session.id) {
      const partner = this.other(current);
      this.silence(current);
      if (partner?.session?.id === session.id) this.silence(partner);
      this.detach(session);
      if (partner && this.users.has(partner.id)) {
        this.status(partner, "ended", this.partnerCountry(session, partner.id), "partner");
        this.emit(partner, { type: "system", text: "Stranger disconnected" });
      }
      this.status(current, "ended", this.partnerCountry(session, current.id), "report");
      this.emit(current, { type: "system", text: "Report sent. This chat has ended." });
    } else {
      this.emit(current, { type: "system", text: "Report sent. Thank you." });
    }
    this.emit(current, { type: "report_received" });
  }

  waitingCount(): number {
    return this.queue.filter((id) => this.users.get(id)?.searching).length;
  }

  isSearching(id: string): boolean {
    return this.users.get(id)?.searching ?? false;
  }

  inChat(id: string): boolean {
    return Boolean(this.users.get(id)?.session);
  }

  close() {
    for (const user of this.users.values()) {
      if (user.typingTimer) clearTimeout(user.typingTimer);
      user.typingTimer = null;
    }
  }

  private beginSearch(user: User, intro: string[]) {
    this.dequeue(user);
    user.held = null;
    user.session = null;
    if (!user.country) return;
    const match = this.takePartner(user);
    this.status(user, "searching");
    for (const line of intro) this.emit(user, { type: "system", text: line });
    if (match) {
      this.pair(user, match);
      return;
    }
    this.queue.push(user.id);
    user.searching = true;
    this.emit(user, { type: "system", text: LOOKING_TEXT });
  }

  private pair(a: User, b: User) {
    if (!a.country || !b.country) return;
    const session: Session = {
      id: randomUUID(),
      countries: { [a.id]: a.country, [b.id]: b.country },
      languages: { [a.id]: a.language, [b.id]: b.language },
      autoTranslate: { [a.id]: a.autoTranslate, [b.id]: b.autoTranslate },
      a: a.id,
      b: b.id,
      ips: {
        [a.id]: { ip: a.ip, ipHash: a.ipHash },
        [b.id]: { ip: b.ip, ipHash: b.ipHash },
      },
      messages: [],
      reportedBy: new Set(),
      usedQuestions: new Set(),
      lastQuestion: null,
      questionReadyAt: 0,
      tail: Promise.resolve(),
    };
    for (const user of [a, b]) {
      const otherId = user.id === a.id ? b.id : a.id;
      const otherCountry = session.countries[otherId] ?? "";
      const otherLanguage = session.languages[otherId] ?? "en";
      const selfLanguage = session.languages[user.id] ?? "en";
      user.searching = false;
      user.held = null;
      user.session = session;
      this.status(user, "connected", otherCountry, undefined, otherLanguage);
      this.emit(user, {
        type: "system",
        text: connectionLabel(
          countryName(otherCountry),
          selfLanguage !== otherLanguage ? languageName(otherLanguage) : null,
        ),
      });
    }
    this.beginQuestion(session, "Icebreaker");
  }

  private takePartner(self: User): User | null {
    let index = 0;
    while (index < this.queue.length) {
      const id = this.queue[index];
      if (!id || id === self.id) {
        index += 1;
        continue;
      }
      const other = this.users.get(id);
      if (!other || !other.searching || other.session || !other.country) {
        this.queue.splice(index, 1);
        if (other) other.searching = false;
        continue;
      }
      if (!mutuallyCompatible(self, other)) {
        index += 1;
        continue;
      }
      this.queue.splice(index, 1);
      other.searching = false;
      return other;
    }
    return null;
  }

  private dequeue(user: User) {
    this.queue = this.queue.filter((id) => id !== user.id);
    user.searching = false;
  }

  private partnerCountry(session: Session, userId: string): string {
    const otherId = session.a === userId ? session.b : session.a;
    return session.countries[otherId] ?? "";
  }

  private detach(session: Session) {
    for (const id of [session.a, session.b]) {
      const user = this.users.get(id);
      if (!user || user.session?.id !== session.id) continue;
      user.session = null;
      user.searching = false;
      user.held = session;
    }
  }

  private other(user: User): User | undefined {
    if (!user.session) return undefined;
    const id = user.session.a === user.id ? user.session.b : user.session.a;
    return this.users.get(id);
  }

  private silence(user: User) {
    const partner = this.other(user);
    const wasTyping = user.typing;
    user.typing = false;
    if (user.typingTimer) {
      clearTimeout(user.typingTimer);
      user.typingTimer = null;
    }
    if (wasTyping && partner) this.emit(partner, { type: "typing", active: false });
  }

  private allowReport(ip: string): boolean {
    const now = this.now();
    const recent = (this.reportLog.get(ip) ?? []).filter((stamp) => now - stamp < 60 * 60 * 1000);
    this.reportLog.set(ip, recent);
    return recent.length < this.reportsPerIpPerHour;
  }

  private markReport(ip: string) {
    const recent = this.reportLog.get(ip) ?? [];
    recent.push(this.now());
    this.reportLog.set(ip, recent);
  }

  private status(
    user: User,
    state: "searching" | "connected" | "ended",
    country?: string,
    endReason?: "partner" | "you" | "report",
    language?: string,
  ) {
    this.emit(user, {
      type: "status",
      state,
      clientTranslate: this.clientTranslate,
      ...(country ? { country, countryName: countryName(country) } : {}),
      ...(language ? { language, languageName: languageName(language) } : {}),
      endReason,
    });
  }

  private enqueue(session: Session, task: () => Promise<void>) {
    const run = session.tail.then(task, task);
    session.tail = run.then(() => undefined, () => undefined);
  }

  private async drain(session: Session) {
    let cursor = session.tail;
    for (;;) {
      await cursor;
      if (session.tail === cursor) return;
      cursor = session.tail;
    }
  }

  private recordChat(
    session: Session,
    fromId: string,
    partnerId: string,
    text: string,
    translation?: DeliveredTranslation,
    relay?: { sourceLanguage: string; targetLanguage: string; clientTranslate: boolean },
  ) {
    const translations: Record<string, DeliveredTranslation> = {};
    if (translation) translations[partnerId] = translation;
    session.messages.push({
      fromId,
      kind: "chat",
      text,
      at: new Date(this.now()).toISOString(),
      translations,
    });
    if (session.messages.length > TRANSCRIPT_MAX) session.messages.shift();
    const partner = this.users.get(partnerId);
    if (!partner || partner.session?.id !== session.id) return;
    if (translation) {
      this.emit(partner, {
        type: "chat",
        text,
        originalText: text,
        translatedText: translation.text,
        sourceLanguage: translation.sourceLanguage,
      });
      return;
    }
    if (relay) {
      this.emit(partner, {
        type: "chat",
        text,
        originalText: text,
        sourceLanguage: relay.sourceLanguage,
        targetLanguage: relay.targetLanguage,
        clientTranslate: relay.clientTranslate,
      });
      return;
    }
    this.emit(partner, { type: "chat", text });
  }

  private beginQuestion(session: Session, label: IcebreakerLabel) {
    const picked = pickIcebreaker(session.usedQuestions, session.lastQuestion, this.random);
    session.usedQuestions = picked.used;
    session.lastQuestion = picked.text;
    session.questionReadyAt = this.now() + this.questionCooldownMs;
    const text = picked.text;
    if (this.clientTranslate) {
      this.publishIcebreaker(session, text, label, new Map());
      return;
    }
    const groups = new Map<string, string[]>();
    if (this.translate) {
      for (const id of [session.a, session.b]) {
        const language = session.languages[id] ?? "en";
        if (language === "en" || session.autoTranslate[id] === false) continue;
        const ids = groups.get(language) ?? [];
        ids.push(id);
        groups.set(language, ids);
      }
    }
    if (groups.size === 0) {
      this.publishIcebreaker(session, text, label, new Map());
      return;
    }
    this.enqueue(session, async () => {
      const translations = new Map<string, DeliveredTranslation>();
      await Promise.all([...groups.entries()].map(async ([language, ids]) => {
        const active = ids.filter((id) => session.autoTranslate[id] !== false);
        if (active.length === 0 || !this.translate) return;
        try {
          const result = await this.translate(text, "en", language);
          if (!result.translated || !result.text.trim() || result.text === text) return;
          for (const id of active) {
            translations.set(id, { text: result.text, sourceLanguage: "en", targetLanguage: language });
          }
        } catch {
          /* The English question is still delivered. */
        }
      }));
      this.publishIcebreaker(session, text, label, translations);
    });
  }

  private publishIcebreaker(
    session: Session,
    text: string,
    label: IcebreakerLabel,
    translations: Map<string, DeliveredTranslation>,
  ) {
    const present = [session.a, session.b].some((id) => this.users.get(id)?.session?.id === session.id);
    if (!present) return;
    const stored: Record<string, DeliveredTranslation> = {};
    for (const [id, value] of translations) stored[id] = value;
    session.messages.push({
      fromId: "",
      kind: "icebreaker",
      text,
      at: new Date(this.now()).toISOString(),
      translations: stored,
    });
    if (session.messages.length > TRANSCRIPT_MAX) session.messages.shift();
    for (const id of [session.a, session.b]) {
      const user = this.users.get(id);
      if (!user || user.session?.id !== session.id) continue;
      const translation = translations.get(id);
      if (translation) {
        this.emit(user, { type: "icebreaker", text, label, translatedText: translation.text, sourceLanguage: "en" });
        continue;
      }
      if (this.clientTranslate) {
        const language = session.languages[id] ?? "en";
        this.emit(user, {
          type: "icebreaker",
          text,
          label,
          sourceLanguage: "en",
          targetLanguage: language,
          clientTranslate: language !== "en" && session.autoTranslate[id] !== false,
        });
        continue;
      }
      this.emit(user, { type: "icebreaker", text, label });
    }
  }

  private transcriptFor(session: Session, viewerId: string): TranscriptLine[] {
    const partnerId = session.a === viewerId ? session.b : session.a;
    return session.messages.map((line) => {
      const translation = line.kind === "icebreaker"
        ? line.translations[viewerId]
        : line.fromId === viewerId
          ? line.translations[partnerId]
          : line.translations[viewerId];
      return {
        from: line.kind === "icebreaker" ? "icebreaker" : line.fromId === viewerId ? "reporter" : "stranger",
        text: line.text,
        at: line.at,
        ...(translation
          ? {
              translatedText: translation.text,
              sourceLanguage: translation.sourceLanguage,
              targetLanguage: translation.targetLanguage,
            }
          : {}),
      };
    });
  }

  private emit(user: User | undefined, message: ServerMessage) {
    if (!user) return;
    this.safeSend(user.send, message);
  }

  private safeSend(send: (message: ServerMessage) => void, message: ServerMessage) {
    try {
      send(message);
    } catch {
      console.error("failed to deliver a chat event");
    }
  }
}

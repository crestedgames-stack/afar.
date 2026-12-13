import { randomUUID } from "node:crypto";
import {
  MESSAGE_MAX,
  NOTE_MAX,
  RATE_LIMIT,
  RATE_WINDOW_MS,
  REPORTS_PER_HOUR,
  TRANSCRIPT_MAX,
  TYPING_IDLE_MS,
  isReportReason,
  sanitizeText,
  type ReportInput,
  type ServerMessage,
} from "./protocol.ts";
import { countryName, isSelectable, normalizeCountryCodes } from "./countries.ts";

export interface ConnectInput {
  id: string;
  ip: string;
  ipHash: string;
}

interface Session {
  id: string;
  countries: Record<string, string>;
  a: string;
  b: string;
  ips: Record<string, { ip: string; ipHash: string }>;
  messages: { fromId: string; text: string; at: string }[];
  reportedBy: Set<string>;
}

interface User {
  id: string;
  ip: string;
  ipHash: string;
  send: (message: ServerMessage) => void;
  country: string | null;
  preferredCountries: string[];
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

  constructor(options: MatchmakerOptions = {}) {
    this.now = options.now ?? (() => Date.now());
    this.typingIdleMs = options.typingIdleMs ?? TYPING_IDLE_MS;
    this.rateLimit = options.rateLimit ?? RATE_LIMIT;
    this.rateWindowMs = options.rateWindowMs ?? RATE_WINDOW_MS;
    this.reportsPerIpPerHour = options.reportsPerIpPerHour ?? REPORTS_PER_HOUR;
    this.isBanned = options.isBanned ?? (() => false);
    this.onReport = options.onReport;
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

  join(id: string, country: unknown, preferredCountries?: unknown) {
    const user = this.users.get(id);
    if (!user || user.session) return;
    if (typeof country !== "string" || !isSelectable(country)) {
      this.emit(user, { type: "error", code: "country", text: "Choose a country from the list." });
      return;
    }
    const nextPreferred = normalizeCountryCodes(preferredCountries);
    if (user.searching && user.country === country && sameCountryList(user.preferredCountries, nextPreferred)) return;
    this.dequeue(user);
    user.country = country;
    user.preferredCountries = nextPreferred;
    this.beginSearch(user, []);
  }

  leave(id: string) {
    const user = this.users.get(id);
    if (!user || user.session) return;
    this.dequeue(user);
    user.held = null;
    this.emit(user, { type: "status", state: "idle" });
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
    user.session.messages.push({ fromId: user.id, text: cleaned.text, at: new Date(now).toISOString() });
    if (user.session.messages.length > TRANSCRIPT_MAX) user.session.messages.shift();
    this.emit(partner, { type: "chat", text: cleaned.text });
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
    const input: ReportInput = {
      reporterCountry,
      reporterCountryName: countryName(reporterCountry),
      reportedCountry,
      reportedCountryName: countryName(reportedCountry),
      reason,
      note: noteText,
      transcript: session.messages.map((line) => ({
        from: line.fromId === user.id ? "reporter" : "stranger",
        text: line.text,
        at: line.at,
      })),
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
      a: a.id,
      b: b.id,
      ips: {
        [a.id]: { ip: a.ip, ipHash: a.ipHash },
        [b.id]: { ip: b.ip, ipHash: b.ipHash },
      },
      messages: [],
      reportedBy: new Set(),
    };
    for (const user of [a, b]) {
      const otherId = user.id === a.id ? b.id : a.id;
      const otherCountry = session.countries[otherId] ?? "";
      user.searching = false;
      user.held = null;
      user.session = session;
      this.status(user, "connected", otherCountry);
      this.emit(user, { type: "system", text: `Connected with a stranger · ${countryName(otherCountry)}` });
    }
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

  private status(user: User, state: "searching" | "connected" | "ended", country?: string, endReason?: "partner" | "you" | "report") {
    this.emit(user, {
      type: "status",
      state,
      ...(country ? { country, countryName: countryName(country) } : {}),
      endReason,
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

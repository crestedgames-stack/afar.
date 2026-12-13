import { createHash, randomBytes, randomUUID } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";
import { BAN_MS, isReportReason, type ReportInput, type ReportRecord } from "./protocol.ts";

export interface BanRecord {
  ip: string;
  ipHash: string;
  until: string;
  createdAt: string;
  reportId: string;
}

interface DiskShape {
  reports: ReportRecord[];
  bans: BanRecord[];
}

function isReport(value: unknown): value is ReportRecord {
  if (!value || typeof value !== "object") return false;
  const report = value as ReportRecord;
  return typeof report.id === "string"
    && typeof report.createdAt === "string"
    && typeof report.reporterCountry === "string"
    && typeof report.reporterCountryName === "string"
    && typeof report.reportedCountry === "string"
    && typeof report.reportedCountryName === "string"
    && isReportReason(report.reason)
    && typeof report.note === "string"
    && Array.isArray(report.transcript)
    && typeof report.reporterIpHash === "string"
    && typeof report.reportedIpHash === "string"
    && typeof report.reportedIp === "string"
    && (report.status === "open" || report.status === "resolved");
}

function isBan(value: unknown): value is BanRecord {
  if (!value || typeof value !== "object") return false;
  const ban = value as BanRecord;
  return typeof ban.ip === "string"
    && typeof ban.ipHash === "string"
    && typeof ban.until === "string"
    && typeof ban.createdAt === "string"
    && typeof ban.reportId === "string";
}

export class Store {
  private readonly dir: string;
  private reports: ReportRecord[] = [];
  private bans: BanRecord[] = [];
  private chain: Promise<void> = Promise.resolve();
  private salt = "";
  private readonly file: string;
  private readonly saltFile: string;

  constructor(dir: string, salt?: string) {
    this.dir = dir;
    this.file = path.join(dir, "store.json");
    this.saltFile = path.join(dir, "ip-salt");
    this.salt = salt?.trim() ?? "";
  }

  async init(): Promise<void> {
    await mkdir(this.dir, { recursive: true });
    if (!this.salt) {
      try {
        this.salt = (await readFile(this.saltFile, "utf8")).trim();
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code !== "ENOENT") throw error;
        this.salt = randomBytes(32).toString("hex");
        await writeFile(this.saltFile, this.salt, { encoding: "utf8", mode: 0o600 });
      }
    }
    if (!this.salt) throw new Error("IP hash salt is empty");
    try {
      const raw = await readFile(this.file, "utf8");
      const parsed = JSON.parse(raw) as Partial<DiskShape>;
      this.reports = Array.isArray(parsed.reports) ? parsed.reports.filter(isReport) : [];
      this.bans = Array.isArray(parsed.bans) ? parsed.bans.filter(isBan) : [];
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "ENOENT") return;
      throw error;
    }
  }

  hashIp(ip: string): string {
    return createHash("sha256").update(this.salt).update("\0").update(ip).digest("hex");
  }

  listReports(): ReportRecord[] {
    return [...this.reports].reverse();
  }

  listBans(now = Date.now()): BanRecord[] {
    return this.bans.filter((ban) => Date.parse(ban.until) > now);
  }

  isBanned(ip: string, now = Date.now()): boolean {
    const hash = this.hashIp(ip);
    return this.bans.some((ban) => Date.parse(ban.until) > now && (ban.ip === ip || ban.ipHash === hash));
  }

  async addReport(input: ReportInput, now = new Date()): Promise<ReportRecord> {
    const report: ReportRecord = {
      ...input,
      transcript: input.transcript.map((line) => ({ ...line })),
      id: randomUUID(),
      createdAt: now.toISOString(),
      status: "open",
      resolvedAt: null,
    };
    await this.mutate(async () => {
      this.reports.push(report);
      await this.persist();
    });
    return report;
  }

  async resolveReport(id: string, now = new Date()): Promise<ReportRecord | null> {
    return this.mutate(async () => {
      const report = this.reports.find((item) => item.id === id);
      if (!report) return null;
      report.status = "resolved";
      report.resolvedAt = now.toISOString();
      await this.persist();
      return report;
    });
  }

  async deleteReport(id: string): Promise<boolean> {
    return this.mutate(async () => {
      const index = this.reports.findIndex((item) => item.id === id);
      if (index < 0) return false;
      this.reports.splice(index, 1);
      await this.persist();
      return true;
    });
  }

  async banReportedIp(id: string, now = Date.now()): Promise<BanRecord | null> {
    return this.mutate(async () => {
      const report = this.reports.find((item) => item.id === id);
      if (!report) return null;
      const until = new Date(now + BAN_MS).toISOString();
      const existing = this.bans.find((ban) => ban.ip === report.reportedIp && Date.parse(ban.until) > now);
      if (existing) {
        if (Date.parse(existing.until) < Date.parse(until)) existing.until = until;
        existing.reportId = report.id;
        await this.persist();
        return existing;
      }
      const ban: BanRecord = {
        ip: report.reportedIp,
        ipHash: report.reportedIpHash,
        until,
        createdAt: new Date(now).toISOString(),
        reportId: report.id,
      };
      this.bans.push(ban);
      await this.persist();
      return ban;
    });
  }

  async liftBan(ip: string): Promise<boolean> {
    return this.mutate(async () => {
      const before = this.bans.length;
      this.bans = this.bans.filter((ban) => ban.ip !== ip);
      if (this.bans.length === before) return false;
      await this.persist();
      return true;
    });
  }

  private async mutate<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.chain.then(fn);
    this.chain = run.then(() => undefined, () => undefined);
    return run;
  }

  private async persist(): Promise<void> {
    const payload: DiskShape = { reports: this.reports, bans: this.bans };
    const tmp = `${this.file}.${process.pid}.tmp`;
    await writeFile(tmp, JSON.stringify(payload, null, 2), "utf8");
    await rename(tmp, this.file);
  }
}

import { createHash, randomBytes, randomUUID } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";
import { BAN_MS, PERMANENT_BAN_MS, isReportReason, type ReportInput, type ReportRecord } from "./protocol.ts";

export type BanLength = "day" | "permanent";
export type StorageKind = "file" | "postgres";

export interface BanRecord {
  ip: string;
  ipHash: string;
  until: string;
  createdAt: string;
  reportId: string;
  /** Set on bans created as permanent. Older records omit it and are classified by duration. */
  permanent?: boolean;
}

export interface ReportStore {
  init(): Promise<void>;
  hashIp(ip: string): string;
  listReports(): ReportRecord[];
  listBans(now?: number): BanRecord[];
  isBanned(ip: string, now?: number): boolean;
  addReport(input: ReportInput, now?: Date): Promise<ReportRecord>;
  resolveReport(id: string, now?: Date): Promise<ReportRecord | null>;
  deleteReport(id: string): Promise<boolean>;
  banReportedIp(id: string, now?: number, length?: BanLength): Promise<BanRecord | null>;
  liftBan(ip: string): Promise<boolean>;
}

export type SqlQuery = (text: string, params?: unknown[]) => Promise<unknown>;

interface DiskShape {
  reports: ReportRecord[];
  bans: BanRecord[];
  salt?: string;
}

export function banLengthMs(length: BanLength): number {
  return length === "permanent" ? PERMANENT_BAN_MS : BAN_MS;
}

/** 24h bans stay 24h. A 999-day span, or the permanent flag, is labeled Permanent. */
export function isPermanentBan(ban: BanRecord): boolean {
  if (ban.permanent === true) return true;
  const created = Date.parse(ban.createdAt);
  const until = Date.parse(ban.until);
  if (!Number.isFinite(created) || !Number.isFinite(until)) return false;
  return until - created >= PERMANENT_BAN_MS - BAN_MS;
}

export function banTypeLabel(ban: BanRecord): "24h" | "Permanent" {
  return isPermanentBan(ban) ? "Permanent" : "24h";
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
    && typeof ban.reportId === "string"
    && (ban.permanent === undefined || typeof ban.permanent === "boolean");
}

function readSnapshot(value: unknown): DiskShape {
  let data = value;
  if (typeof data === "string") {
    try {
      data = JSON.parse(data) as unknown;
    } catch {
      data = null;
    }
  }
  if (!data || typeof data !== "object") return { reports: [], bans: [] };
  const parsed = data as Partial<DiskShape>;
  return {
    reports: Array.isArray(parsed.reports) ? parsed.reports.filter(isReport) : [],
    bans: Array.isArray(parsed.bans) ? parsed.bans.filter(isBan) : [],
    salt: typeof parsed.salt === "string" ? parsed.salt : undefined,
  };
}

function rowsOf(result: unknown): Record<string, unknown>[] {
  if (Array.isArray(result)) return result.filter((row): row is Record<string, unknown> => !!row && typeof row === "object");
  if (result && typeof result === "object" && Array.isArray((result as { rows?: unknown }).rows)) {
    return rowsOf((result as { rows: unknown }).rows);
  }
  return [];
}

abstract class MemoryStore implements ReportStore {
  protected reports: ReportRecord[] = [];
  protected bans: BanRecord[] = [];
  protected salt = "";
  private chain: Promise<void> = Promise.resolve();

  abstract init(): Promise<void>;
  protected abstract persist(): Promise<void>;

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

  async banReportedIp(id: string, now = Date.now(), length: BanLength = "day"): Promise<BanRecord | null> {
    return this.mutate(async () => {
      const report = this.reports.find((item) => item.id === id);
      if (!report) return null;
      const until = new Date(now + banLengthMs(length)).toISOString();
      const permanent = length === "permanent";
      const existing = this.bans.find((ban) => ban.ip === report.reportedIp && Date.parse(ban.until) > now);
      if (existing) {
        if (Date.parse(existing.until) < Date.parse(until)) existing.until = until;
        if (permanent) existing.permanent = true;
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
        ...(permanent ? { permanent: true } : {}),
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

  protected replaceContents(snapshot: DiskShape) {
    this.reports = snapshot.reports;
    this.bans = snapshot.bans;
  }

  protected snapshot(): DiskShape {
    return { reports: this.reports, bans: this.bans, salt: this.salt };
  }

  private async mutate<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.chain.then(fn);
    this.chain = run.then(() => undefined, () => undefined);
    return run;
  }
}

export class Store extends MemoryStore {
  private readonly dir: string;
  private readonly file: string;
  private readonly saltFile: string;

  constructor(dir: string, salt?: string) {
    super();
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
      this.replaceContents(readSnapshot(JSON.parse(raw) as unknown));
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "ENOENT") return;
      throw error;
    }
  }

  protected async persist(): Promise<void> {
    const payload: DiskShape = { reports: this.reports, bans: this.bans };
    const tmp = `${this.file}.${process.pid}.tmp`;
    await writeFile(tmp, JSON.stringify(payload, null, 2), "utf8");
    await rename(tmp, this.file);
  }
}

const STORE_TABLE = `CREATE TABLE IF NOT EXISTS afar_store (
  id integer PRIMARY KEY,
  payload jsonb NOT NULL
)`;

export class PostgresStore extends MemoryStore {
  private readonly sql: SqlQuery;

  constructor(sql: SqlQuery, salt?: string) {
    super();
    this.sql = sql;
    this.salt = salt?.trim() ?? "";
  }

  async init(): Promise<void> {
    await this.sql(STORE_TABLE);
    const result = await this.sql("SELECT payload FROM afar_store WHERE id = 1");
    const row = rowsOf(result)[0];
    const snapshot = readSnapshot(row?.payload);
    this.replaceContents(snapshot);
    if (!this.salt) this.salt = snapshot.salt?.trim() ?? "";
    if (!this.salt) {
      this.salt = randomBytes(32).toString("hex");
      await this.persist();
    }
    if (!this.salt) throw new Error("IP hash salt is empty");
  }

  protected async persist(): Promise<void> {
    await this.sql(
      `INSERT INTO afar_store (id, payload) VALUES (1, $1::jsonb)
       ON CONFLICT (id) DO UPDATE SET payload = EXCLUDED.payload`,
      [JSON.stringify(this.snapshot())],
    );
  }
}

async function neonQuery(databaseUrl: string): Promise<SqlQuery> {
  const { neon } = await import("@neondatabase/serverless");
  const sql = neon(databaseUrl);
  return (text, params = []) => sql.query(text, params);
}

export async function openStore(options: {
  dataDir: string;
  salt?: string;
  databaseUrl?: string;
  sql?: SqlQuery;
}): Promise<{ store: ReportStore; kind: StorageKind }> {
  const databaseUrl = options.databaseUrl?.trim() || "";
  if (databaseUrl || options.sql) {
    try {
      const sql = options.sql ?? await neonQuery(databaseUrl);
      const store = new PostgresStore(sql, options.salt);
      await store.init();
      console.log("Storage: postgres");
      return { store, kind: "postgres" };
    } catch (error) {
      const detail = error instanceof Error ? error.message : "connection failed";
      console.error(`Storage: Postgres is unreachable (${detail}). Using the file store.`);
    }
  }
  const store = new Store(options.dataDir, options.salt);
  await store.init();
  console.log("Storage: file");
  return { store, kind: "file" };
}

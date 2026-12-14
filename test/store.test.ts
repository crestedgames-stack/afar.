import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { BAN_MS, PERMANENT_BAN_MS, type ReportInput } from "../src/protocol.ts";
import {
  PostgresStore,
  Store,
  banTypeLabel,
  openStore,
  type SqlQuery,
} from "../src/store.ts";

const now = Date.parse("2026-06-01T00:00:00.000Z");

function reportInput(ip: string, note = "note"): ReportInput {
  return {
    reporterCountry: "US",
    reporterCountryName: "United States",
    reportedCountry: "CA",
    reportedCountryName: "Canada",
    reason: "spam",
    note,
    transcript: [{ from: "stranger", text: "hello", at: "2026-06-01T00:00:00.000Z" }],
    reporterIpHash: "r".repeat(64),
    reportedIpHash: "p".repeat(64),
    reportedIp: ip,
  };
}

function memorySql() {
  let payload: string | null = null;
  const queries: string[] = [];
  const sql: SqlQuery = async (text, params = []) => {
    const compact = text.replace(/\s+/g, " ").trim();
    queries.push(compact);
    if (compact.startsWith("CREATE TABLE")) return [];
    if (compact.startsWith("SELECT payload")) return payload ? [{ payload }] : [];
    if (compact.startsWith("INSERT INTO afar_store")) {
      payload = String(params[0]);
      return [];
    }
    throw new Error(`unexpected SQL: ${compact}`);
  };
  return {
    sql,
    queries,
    read(): { reports: { note?: string }[]; bans: { ip?: string; ipHash?: string; permanent?: boolean }[]; salt?: string } | null {
      return payload ? JSON.parse(payload) as { reports: { note?: string }[]; bans: { ip?: string; ipHash?: string; permanent?: boolean }[]; salt?: string } : null;
    },
  };
}

async function withConsole(run: (logs: string[], errors: string[]) => Promise<void>) {
  const logs: string[] = [];
  const errors: string[] = [];
  const originalLog = console.log;
  const originalError = console.error;
  console.log = (...args: unknown[]) => {
    logs.push(args.map((item) => String(item)).join(" "));
  };
  console.error = (...args: unknown[]) => {
    errors.push(args.map((item) => String(item)).join(" "));
  };
  try {
    await run(logs, errors);
  } finally {
    console.log = originalLog;
    console.error = originalError;
  }
}

test("file store keeps a legacy 24h ban and labels a 999-day span as permanent", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "afar-store-"));
  try {
    const store = new Store(dir, "test-salt");
    await store.init();
    const saved = await store.addReport(reportInput("203.0.113.50", "first"), new Date(now));
    const day = await store.banReportedIp(saved.id, now, "day");
    assert.ok(day);
    assert.equal(Date.parse(day.until) - now, BAN_MS);
    assert.equal(day.permanent, undefined);
    assert.equal(banTypeLabel(day), "24h");
    assert.equal(store.isBanned("203.0.113.50", now + BAN_MS - 1), true);
    assert.equal(store.isBanned("203.0.113.50", now + BAN_MS + 1), false);

    const raw = JSON.parse(await readFile(path.join(dir, "store.json"), "utf8")) as {
      bans: { ip: string; ipHash: string; until: string; permanent?: boolean }[];
    };
    delete raw.bans[0]?.permanent;
    await writeFile(path.join(dir, "store.json"), JSON.stringify(raw));
    const legacy = new Store(dir, "test-salt");
    await legacy.init();
    const legacyBan = legacy.listBans(now)[0];
    assert.ok(legacyBan);
    assert.equal(banTypeLabel(legacyBan), "24h");
    assert.equal(legacy.isBanned("203.0.113.50", now + 1_000), true);

    raw.bans[0]!.until = new Date(now + PERMANENT_BAN_MS).toISOString();
    raw.bans[0]!.ip = "198.51.100.8";
    raw.bans[0]!.ipHash = store.hashIp("203.0.113.50");
    await writeFile(path.join(dir, "store.json"), JSON.stringify(raw));
    const byHash = new Store(dir, "test-salt");
    await byHash.init();
    const hashed = byHash.listBans(now)[0];
    assert.ok(hashed);
    assert.equal(banTypeLabel(hashed), "Permanent");
    assert.equal(byHash.isBanned("203.0.113.50", now + BAN_MS + 1), true);
    assert.equal(byHash.isBanned("198.51.100.8", now + 1_000), true);
    assert.equal(byHash.isBanned("203.0.113.50", now + PERMANENT_BAN_MS + 1), false);

    const permanent = await store.banReportedIp(saved.id, now, "permanent");
    assert.ok(permanent);
    assert.equal(permanent.permanent, true);
    assert.equal(Date.parse(permanent.until) - now, PERMANENT_BAN_MS);
    const shortened = await store.banReportedIp(saved.id, now + 5_000, "day");
    assert.equal(shortened?.until, permanent.until);
    assert.equal(shortened?.permanent, true);
    assert.equal(await store.liftBan("203.0.113.50"), true);
    assert.equal(store.isBanned("203.0.113.50", now + 1_000), false);
    assert.equal(await store.liftBan("203.0.113.50"), false);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("postgres store matches file ban semantics and reloads from the saved row", async () => {
  const db = memorySql();
  const store = new PostgresStore(db.sql, "pg-salt");
  await store.init();
  assert.match(db.queries.join("\n"), /CREATE TABLE IF NOT EXISTS afar_store/);
  const first = await store.addReport(reportInput("203.0.113.7", "first"), new Date(now));
  const second = await store.addReport(reportInput("203.0.113.8", "second"), new Date(now + 60_000));
  assert.deepEqual(store.listReports().map((item) => item.note), ["second", "first"]);

  const reloaded = new PostgresStore(db.sql, "pg-salt");
  await reloaded.init();
  assert.deepEqual(reloaded.listReports().map((item) => item.note), ["second", "first"]);
  assert.equal(reloaded.hashIp("203.0.113.7"), store.hashIp("203.0.113.7"));

  const resolved = await reloaded.resolveReport(second.id, new Date(now + 120_000));
  assert.equal(resolved?.status, "resolved");
  assert.equal(await reloaded.deleteReport(first.id), true);
  assert.equal(reloaded.listReports().some((item) => item.id === first.id), false);

  const day = await reloaded.banReportedIp(second.id, now, "day");
  assert.ok(day);
  assert.equal(Date.parse(day.until) - now, BAN_MS);
  assert.equal(reloaded.isBanned("203.0.113.8", now + 1_000), true);
  assert.equal(reloaded.listBans(now + BAN_MS + 1).length, 0);

  const current = db.read();
  assert.ok(current?.bans[0]);
  const holder = memorySql();
  await holder.sql(
    "INSERT INTO afar_store (id, payload) VALUES (1, $1::jsonb) ON CONFLICT (id) DO UPDATE SET payload = EXCLUDED.payload",
    [JSON.stringify({
      ...current,
      bans: [{ ...current.bans[0], ip: "198.51.100.9", ipHash: store.hashIp("203.0.113.8") }],
    })],
  );
  const byHash = new PostgresStore(holder.sql, "pg-salt");
  await byHash.init();
  assert.equal(byHash.isBanned("203.0.113.8", now + 1_000), true);
  assert.equal(byHash.isBanned("198.51.100.9", now + 1_000), true);
  assert.equal(banTypeLabel(byHash.listBans(now)[0]!), "24h");

  const forever = await byHash.banReportedIp(second.id, now, "permanent");
  assert.ok(forever);
  assert.equal(forever.permanent, true);
  assert.equal(Date.parse(forever.until) - now, PERMANENT_BAN_MS);
  assert.equal(banTypeLabel(forever), "Permanent");
  assert.equal(byHash.isBanned("203.0.113.8", now + BAN_MS + 1), true);
  assert.equal(await byHash.liftBan("203.0.113.8"), true);
  assert.equal(byHash.listBans(now).some((ban) => ban.ip === "203.0.113.8"), false);
  assert.equal(byHash.isBanned("203.0.113.8", now + 1_000), true);
  assert.equal(await byHash.liftBan("198.51.100.9"), true);
  assert.equal(byHash.isBanned("203.0.113.8", now + 1_000), false);
  assert.match(holder.queries.join("\n"), /CREATE TABLE IF NOT EXISTS afar_store/);
});

test("an unreachable database falls back to the file store", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "afar-fallback-"));
  try {
    await withConsole(async (logs, errors) => {
      const opened = await openStore({
        dataDir: dir,
        salt: "fallback-salt",
        databaseUrl: "postgres://nowhere.example/afar",
        sql: async () => {
          throw new Error("connect ECONNREFUSED");
        },
      });
      assert.equal(opened.kind, "file");
      assert.match(errors.join("\n"), /Postgres is unreachable \(connect ECONNREFUSED\)/);
      assert.match(logs.join("\n"), /Storage: file/);
      await opened.store.addReport(reportInput("203.0.113.3", "kept"), new Date(now));
    });
    const again = new Store(dir, "fallback-salt");
    await again.init();
    assert.deepEqual(again.listReports().map((item) => item.note), ["kept"]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("openStore logs postgres when the database accepts the startup query", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "afar-pg-log-"));
  const db = memorySql();
  try {
    await withConsole(async (logs, errors) => {
      const opened = await openStore({
        dataDir: dir,
        salt: "pg-salt",
        databaseUrl: "postgres://example.neon.tech/afar",
        sql: db.sql,
      });
      assert.equal(opened.kind, "postgres");
      assert.equal(errors.length, 0);
      assert.match(logs.join("\n"), /Storage: postgres/);
      assert.match(db.queries.join("\n"), /CREATE TABLE IF NOT EXISTS afar_store/);
    });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

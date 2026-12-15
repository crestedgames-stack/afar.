import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { emailText } from "../src/email.ts";
import { renderAdmin } from "../src/html.ts";
import { PERMANENT_BAN_MS, type ReportRecord } from "../src/protocol.ts";
import { Store } from "../src/store.ts";
import { cookieHeader, Sock, startTestServer } from "./support.ts";

const root = fileURLToPath(new URL("..", import.meta.url));

function report(over: Partial<ReportRecord> = {}): ReportRecord {
  return {
    id: "22222222-2222-4222-8222-222222222222",
    createdAt: "2026-12-13T05:04:00.000Z",
    reporterCountry: "JP",
    reporterCountryName: "Japan",
    reportedCountry: "CA",
    reportedCountryName: "Canada",
    reason: "spam",
    note: "hello <script>alert(1)</script>",
    transcript: [{ from: "stranger", text: "<img src=x onerror=alert(1)>", at: "2026-12-13T05:04:01.000Z" }],
    reporterIpHash: "a".repeat(64),
    reportedIpHash: "b".repeat(64),
    reportedIp: "203.0.113.44",
    status: "open",
    resolvedAt: null,
    ...over,
  };
}

test("admin HTML escapes transcript text", () => {
  const html = renderAdmin({ reports: [report()], bans: [], notice: null });
  assert.match(html, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/);
  assert.match(html, /&lt;img src=x onerror=alert\(1\)&gt;/);
  assert.doesNotMatch(html, /<script>alert/);
  assert.doesNotMatch(html, /<img src=x/);
});

test("admin transcripts label icebreakers and escaped translations", () => {
  const html = renderAdmin({
    reports: [report({
      transcript: [
        {
          from: "icebreaker",
          text: "Do you like anime?",
          at: "2026-12-13T05:04:01.000Z",
          translatedText: "<b>¿Te gusta el anime?</b>",
          sourceLanguage: "en",
          targetLanguage: "es",
        },
        { from: "stranger", text: "hello", at: "2026-12-13T05:04:02.000Z" },
      ],
    })],
    bans: [],
    notice: null,
  });
  assert.match(html, />Icebreaker</);
  assert.match(html, /Do you like anime\?/);
  assert.match(html, /Translated · Spanish: &lt;b&gt;¿Te gusta el anime\?&lt;\/b&gt;/);
  assert.doesNotMatch(html, /<b>¿Te gusta/);
  assert.match(html, />Stranger</);
});

test("admin labels the offender IP on the report and the active ban", () => {
  const html = renderAdmin({
    reports: [report({ reportedIp: "198.51.100.77<img>", reportedIpHash: "f".repeat(64) })],
    bans: [{
      ip: "198.51.100.77<img>",
      ipHash: "f".repeat(64),
      until: "2026-12-14T05:04:00.000Z",
      createdAt: "2026-12-13T05:04:00.000Z",
      reportId: "22222222-2222-4222-8222-222222222222",
    }],
    notice: null,
  });
  assert.equal((html.match(/Offender IP:/g) ?? []).length, 2);
  assert.match(html, /Offender IP: <code>198\.51\.100\.77&lt;img&gt;<\/code>/);
  assert.match(html, new RegExp(`IP hash: <code>${"f".repeat(64)}</code>`));
  assert.match(html, /Lift ban for 198\.51\.100\.77&lt;img&gt;/);
  assert.match(html, /name="ip" value="198\.51\.100\.77&lt;img&gt;"/);
  assert.match(html, /class="ban-kind">24h</);
  assert.match(html, /24h ban until /);
  assert.match(html, />Ban 24h</);
  assert.match(html, />Ban permanently</);
  assert.doesNotMatch(html, /<img>/);

  const permanent = renderAdmin({
    reports: [report({ reportedIp: "203.0.113.8" })],
    bans: [{
      ip: "203.0.113.8",
      ipHash: "a".repeat(64),
      until: "2029-08-30T05:04:00.000Z",
      createdAt: "2026-12-13T05:04:00.000Z",
      reportId: "22222222-2222-4222-8222-222222222222",
      permanent: true,
    }],
    notice: "That IP is banned permanently.",
  });
  assert.match(permanent, /class="ban-kind">Permanent</);
  assert.match(permanent, /Permanent ban until /);
  assert.match(permanent, /That IP is banned permanently/);
  assert.match(permanent, /until 2029-08-30 05:04 UTC/);
  assert.match(permanent, /Lift ban for 203\.0\.113\.8/);
});

test("the client inserts chat text as text, not HTML", async () => {
  const source = await readFile(path.join(root, "src/client/main.ts"), "utf8");
  const copy = await readFile(path.join(root, "src/i18n.ts"), "utf8");
  assert.equal(/\binnerHTML\b/.test(source), false);
  assert.equal(/\bouterHTML\b/.test(source), false);
  assert.equal(/\binsertAdjacentHTML\b/.test(source), false);
  assert.equal(/\bdocument\.write\b/.test(source), false);
  assert.match(copy, /Be respectful · No harassment or explicit content/);
  assert.doesNotMatch(source, /under-18|minors mode|NSFW|18\+|dating site/i);
});

test("reports survive a restart and stay newest first", async () => {
  const server = await startTestServer();
  try {
    await server.app.store.addReport({
      reporterCountry: "JP",
      reporterCountryName: "Japan",
      reportedCountry: "CA",
      reportedCountryName: "Canada",
      reason: "spam",
      note: "first",
      transcript: [],
      reporterIpHash: "r1",
      reportedIpHash: "p1",
      reportedIp: "203.0.113.1",
    }, new Date("2026-12-13T05:00:00.000Z"));
    await server.app.store.addReport({
      reporterCountry: "CA",
      reporterCountryName: "Canada",
      reportedCountry: "JP",
      reportedCountryName: "Japan",
      reason: "other",
      note: "second",
      transcript: [],
      reporterIpHash: "r2",
      reportedIpHash: "p2",
      reportedIp: "203.0.113.2",
    }, new Date("2026-12-13T06:00:00.000Z"));
    const again = new Store(server.dataDir, "test-salt");
    await again.init();
    const notes = again.listReports().map((item) => item.note);
    assert.deepEqual(notes, ["second", "first"]);
    assert.equal(again.hashIp("203.0.113.2"), server.app.store.hashIp("203.0.113.2"));
  } finally {
    await server.close();
  }
});

test("admin stays closed until a password is set", async () => {
  const server = await startTestServer();
  try {
    await server.app.store.addReport({
      reporterCountry: "JP",
      reporterCountryName: "Japan",
      reportedCountry: "CA",
      reportedCountryName: "Canada",
      reason: "harassment",
      note: "SECRET-TRANSCRIPT-LINE",
      transcript: [{ from: "stranger", text: "SECRET-TRANSCRIPT-LINE", at: "2026-12-13T05:00:00.000Z" }],
      reporterIpHash: "r",
      reportedIpHash: "p",
      reportedIp: "203.0.113.9",
    });
    const page = await fetch(`${server.url}/admin`);
    const html = await page.text();
    assert.equal(page.status, 200);
    assert.match(html, /ADMIN_PASSWORD/);
    assert.equal(html.includes("SECRET-TRANSCRIPT-LINE"), false);
    const api = await fetch(`${server.url}/admin/api/reports`);
    assert.equal(api.status, 403);
    const body = await api.json() as { error: string };
    assert.equal(body.error, "admin_disabled");
  } finally {
    await server.close();
  }
});

test("admin auth, listing, resolve, delete, and a temporary IP ban", async () => {
  const calls: string[] = [];
  const server = await startTestServer({
    password: "test-admin-password",
    mailer: {
      async send() {
        calls.push("send");
        throw new Error("mailbox down");
      },
    },
  });
  const sockets: Sock[] = [];
  try {
    const wrong = await fetch(`${server.url}/admin/api/login`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ password: "nope" }),
    });
    assert.equal(wrong.status, 401);
    const locked = await fetch(`${server.url}/admin/api/reports`);
    assert.equal(locked.status, 401);

    const form = await fetch(`${server.url}/admin/login`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: "password=test-admin-password",
      redirect: "manual",
    });
    assert.equal(form.status, 303);
    const cookie = cookieHeader(form);

    const healthBefore = await fetch(`${server.url}/health`);
    assert.deepEqual(await healthBefore.json(), { ok: true, connections: 0 });

    const a = new Sock(server.wsUrl);
    const b = new Sock(server.wsUrl);
    sockets.push(a, b);
    await a.opened();
    await b.opened();
    a.send({ type: "join", country: "JP" });
    b.send({ type: "join", country: "CA" });
    const aConnected = await a.next((message) => message.type === "status" && message.state === "connected");
    const bConnected = await b.next((message) => message.type === "status" && message.state === "connected");
    assert.equal(aConnected.type === "status" && aConnected.countryName, "Canada");
    assert.equal(bConnected.type === "status" && bConnected.countryName, "Japan");
    a.send({ type: "message", text: "hello from a" });
    await b.next((message) => message.type === "chat" && message.text === "hello from a");
    b.send({ type: "message", text: "hello from b" });
    await a.next((message) => message.type === "chat" && message.text === "hello from b");
    a.send({ type: "report", reason: "harassment", note: "testing the report" });
    await a.next((message) => message.type === "report_received");
    await b.next((message) => message.type === "system" && message.text === "Stranger disconnected");
    await new Promise((resolve) => setTimeout(resolve, 30));
    assert.equal(calls.length, 1);

    const listed = await fetch(`${server.url}/admin/api/reports`, { headers: { cookie } });
    assert.equal(listed.status, 200);
    const payload = await listed.json() as { reports: ReportRecord[] };
    assert.equal(payload.reports.length, 1);
    const saved = payload.reports[0];
    assert.ok(saved);
    assert.equal(saved.reason, "harassment");
    assert.equal(saved.note, "testing the report");
    assert.equal(saved.reporterCountryName, "Japan");
    assert.equal(saved.reportedCountryName, "Canada");
    assert.equal(saved.status, "open");
    assert.equal(saved.reportedIp, "127.0.0.1");
    assert.equal(saved.transcript.some((line) => line.text === "hello from a" && line.from === "reporter"), true);
    assert.equal(saved.transcript.some((line) => line.text === "hello from b" && line.from === "stranger"), true);

    const page = await fetch(`${server.url}/admin`, { headers: { cookie } });
    const html = await page.text();
    assert.match(html, /Harassment/);
    assert.match(html, /testing the report/);
    assert.match(html, /127\.0\.0\.1/);

    const resolved = await fetch(`${server.url}/admin/api/reports/${saved.id}/resolve`, {
      method: "POST",
      headers: { cookie },
    });
    assert.equal(resolved.status, 200);
    const openAgain = await fetch(`${server.url}/admin/api/reports`, { headers: { cookie } });
    const afterResolve = await openAgain.json() as { reports: ReportRecord[] };
    assert.equal(afterResolve.reports[0]?.status, "resolved");

    const banned = await fetch(`${server.url}/admin/api/reports/${saved.id}/ban`, {
      method: "POST",
      headers: { cookie },
    });
    assert.equal(banned.status, 200);
    await Promise.all([a.untilClosed(), b.untilClosed()]);
    const blocked = new Sock(server.wsUrl);
    sockets.push(blocked);
    const refusal = await blocked.next((message) => message.type === "banned");
    assert.equal(refusal.type, "banned");
    await blocked.untilClosed();

    const health = await fetch(`${server.url}/health`);
    const healthBody = await health.json() as { ok: boolean; connections: number };
    assert.equal(healthBody.ok, true);
    assert.equal(healthBody.connections, 0);

    const lifted = await fetch(`${server.url}/admin/api/bans/lift`, {
      method: "POST",
      headers: { cookie, "content-type": "application/json" },
      body: JSON.stringify({ ip: "127.0.0.1" }),
    });
    assert.equal(lifted.status, 200);
    const allowed = new Sock(server.wsUrl);
    sockets.push(allowed);
    const online = await allowed.next((message) => message.type === "online" || message.type === "banned");
    assert.equal(online.type, "online");
    if (online.type === "online") assert.equal(online.count, 1);

    const removed = await fetch(`${server.url}/admin/api/reports/${saved.id}/delete`, {
      method: "DELETE",
      headers: { cookie },
    });
    assert.equal(removed.status, 200);
    const empty = await fetch(`${server.url}/admin/api/reports`, { headers: { cookie } });
    const emptyBody = await empty.json() as { reports: ReportRecord[] };
    assert.equal(emptyBody.reports.length, 0);

    const stray = await fetch(`${server.url}/fonts/..%2f..%2fpackage.json`);
    assert.equal(stray.status, 404);
    allowed.close();
    await allowed.untilClosed();
  } finally {
    for (const socket of sockets) {
      if (socket.ws.readyState === socket.ws.OPEN) socket.close();
    }
    await server.close();
  }
});

test("same-site admin forms still work when the browser sends Origin null", async () => {
  const server = await startTestServer({ password: "test-admin-password" });
  try {
    const sameSite = await fetch(`${server.url}/admin/login`, {
      method: "POST",
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        origin: "null",
        "sec-fetch-site": "same-origin",
      },
      body: "password=test-admin-password",
      redirect: "manual",
    });
    assert.equal(sameSite.status, 303);
    const crossSite = await fetch(`${server.url}/admin/login`, {
      method: "POST",
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        origin: "https://evil.example",
        "sec-fetch-site": "cross-site",
      },
      body: "password=test-admin-password",
      redirect: "manual",
    });
    assert.equal(crossSite.status, 403);
  } finally {
    await server.close();
  }
});

test("login attempts are limited", async () => {
  const server = await startTestServer({ password: "correct-horse" });
  try {
    for (let i = 0; i < 8; i += 1) {
      const response = await fetch(`${server.url}/admin/api/login`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ password: "wrong" }),
      });
      assert.equal(response.status, 401);
    }
    const limited = await fetch(`${server.url}/admin/api/login`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ password: "correct-horse" }),
    });
    assert.equal(limited.status, 429);
  } finally {
    await server.close();
  }
});

test("reports, emails, and active bans show the offender IP from X-Forwarded-For", async () => {
  const mailed: ReportRecord[] = [];
  const server = await startTestServer({
    password: "test-admin-password",
    trustProxy: true,
    mailer: {
      async send(report) {
        mailed.push(report);
        return { sent: true };
      },
    },
  });
  const sockets: Sock[] = [];
  try {
    const form = await fetch(`${server.url}/admin/login`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: "password=test-admin-password",
      redirect: "manual",
    });
    const cookie = cookieHeader(form);
    const offender = new Sock(server.wsUrl, { "x-forwarded-for": "198.51.100.77, 10.0.0.8" });
    const reporter = new Sock(server.wsUrl);
    sockets.push(offender, reporter);
    await offender.opened();
    await reporter.opened();
    offender.send({ type: "join", country: "US", preferredCountries: [] });
    reporter.send({ type: "join", country: "CA", preferredCountries: ["US"] });
    await offender.next((message) => message.type === "status" && message.state === "connected");
    await reporter.next((message) => message.type === "status" && message.state === "connected");
    reporter.send({ type: "report", reason: "spam", note: "check the ip" });
    await reporter.next((message) => message.type === "report_received");

    assert.equal(mailed.length, 1);
    assert.equal(mailed[0]?.reportedIp, "198.51.100.77");
    assert.match(emailText(mailed[0]!), /Offender IP: 198\.51\.100\.77/);
    assert.match(emailText(mailed[0]!), /Offender IP hash:/);

    const listed = await fetch(`${server.url}/admin/api/reports`, { headers: { cookie } });
    assert.equal(listed.status, 200);
    const payload = await listed.json() as { reports: ReportRecord[]; bans: { ip: string; ipHash: string }[] };
    assert.equal(payload.reports[0]?.reportedIp, "198.51.100.77");
    assert.notEqual(payload.reports[0]?.reportedIp, "127.0.0.1");
    const reportId = payload.reports[0]?.id;
    assert.ok(reportId);

    const page = await fetch(`${server.url}/admin`, { headers: { cookie } });
    const html = await page.text();
    assert.match(html, /Offender IP: <code>198\.51\.100\.77<\/code>/);
    assert.match(html, new RegExp(payload.reports[0]?.reportedIpHash ?? "missing-hash"));

    const banned = await fetch(`${server.url}/admin/api/reports/${reportId}/ban`, {
      method: "POST",
      headers: { cookie },
    });
    assert.equal(banned.status, 200);
    const banBody = await banned.json() as { ban: { ip: string; ipHash: string } };
    assert.equal(banBody.ban.ip, "198.51.100.77");
    assert.equal(banBody.ban.ipHash, payload.reports[0]?.reportedIpHash);
    await offender.untilClosed();

    const bannedPage = await fetch(`${server.url}/admin`, { headers: { cookie } });
    const bannedHtml = await bannedPage.text();
    assert.equal((bannedHtml.match(/Offender IP:/g) ?? []).length, 2);
    assert.match(bannedHtml, /Lift ban for 198\.51\.100\.77/);
    assert.match(bannedHtml, /class="ban-kind">24h</);
    assert.match(bannedHtml, /IP hash: <code>[0-9a-f]{64}<\/code>/);

    const blocked = new Sock(server.wsUrl, { "x-forwarded-for": "198.51.100.77" });
    const stillLocal = new Sock(server.wsUrl);
    sockets.push(blocked, stillLocal);
    const refusal = await blocked.next((message) => message.type === "banned" || message.type === "online");
    assert.equal(refusal.type, "banned");
    await blocked.untilClosed();
    const localOnline = await stillLocal.next((message) => message.type === "online" || message.type === "banned");
    assert.equal(localOnline.type, "online");

    const lifted = await fetch(`${server.url}/admin/bans/lift`, {
      method: "POST",
      headers: { cookie, "content-type": "application/x-www-form-urlencoded" },
      body: "ip=198.51.100.77",
      redirect: "manual",
    });
    assert.equal(lifted.status, 303);
    const afterLift = await fetch(`${server.url}/admin/api/reports`, { headers: { cookie } });
    const cleared = await afterLift.json() as { bans: unknown[] };
    assert.equal(cleared.bans.length, 0);

    const allowed = new Sock(server.wsUrl, { "x-forwarded-for": "198.51.100.77, 10.0.0.8" });
    sockets.push(allowed);
    const online = await allowed.next((message) => message.type === "online" || message.type === "banned");
    assert.equal(online.type, "online");
    const health = await fetch(`${server.url}/health`);
    const healthBody = await health.json() as { ok: boolean };
    assert.equal(healthBody.ok, true);
  } finally {
    for (const socket of sockets) {
      if (socket.ws.readyState === socket.ws.OPEN) socket.close();
    }
    await server.close();
  }
});

test("a permanent ban is a 999-day ban labeled Permanent", async () => {
  const server = await startTestServer({ password: "test-admin-password" });
  try {
    const form = await fetch(`${server.url}/admin/login`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: "password=test-admin-password",
      redirect: "manual",
    });
    const cookie = cookieHeader(form);
    const saved = await server.app.store.addReport({
      reporterCountry: "US",
      reporterCountryName: "United States",
      reportedCountry: "MX",
      reportedCountryName: "Mexico",
      reason: "harassment",
      note: "keep them out",
      transcript: [],
      reporterIpHash: "a".repeat(64),
      reportedIpHash: "b".repeat(64),
      reportedIp: "203.0.113.40",
    });
    const banned = await fetch(`${server.url}/admin/reports/${saved.id}/ban-permanent`, {
      method: "POST",
      headers: { cookie },
      redirect: "manual",
    });
    assert.equal(banned.status, 303);
    const location = banned.headers.get("location") ?? "";
    assert.match(location, /notice=banned_permanent/);
    const page = await fetch(new URL(location, server.url), { headers: { cookie } });
    const html = await page.text();
    assert.match(html, /That IP is banned permanently/);
    assert.match(html, /class="ban-kind">Permanent</);
    assert.match(html, /Permanent ban until /);
    assert.match(html, />Ban 24h</);
    assert.match(html, />Ban permanently</);
    const active = server.app.store.listBans()[0];
    assert.ok(active);
    assert.equal(active.permanent, true);
    assert.ok(Date.parse(active.until) - Date.now() > PERMANENT_BAN_MS - 60_000);
    assert.equal(server.app.store.isBanned("203.0.113.40"), true);
  } finally {
    await server.close();
  }
});

import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { renderAdmin } from "../src/html.ts";
import type { ReportRecord } from "../src/protocol.ts";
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

test("the client inserts chat text as text, not HTML", async () => {
  const source = await readFile(path.join(root, "src/client/main.ts"), "utf8");
  assert.equal(/\binnerHTML\b/.test(source), false);
  assert.equal(/\bouterHTML\b/.test(source), false);
  assert.equal(/\binsertAdjacentHTML\b/.test(source), false);
  assert.equal(/\bdocument\.write\b/.test(source), false);
  assert.match(source, /Be respectful · No harassment or explicit content/);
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

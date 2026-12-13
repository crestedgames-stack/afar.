import assert from "node:assert/strict";
import net from "node:net";
import { test } from "node:test";
import { createMailer, emailText } from "../src/email.ts";
import type { ReportRecord } from "../src/protocol.ts";

function sample(): ReportRecord {
  return {
    id: "11111111-1111-4111-8111-111111111111",
    createdAt: "2026-12-13T05:00:00.000Z",
    reporterCountry: "JP",
    reporterCountryName: "Japan",
    reportedCountry: "CA",
    reportedCountryName: "Canada",
    reason: "harassment",
    note: "kept interrupting",
    transcript: [
      { from: "reporter", text: "hello", at: "2026-12-13T05:00:01.000Z" },
      { from: "stranger", text: "go away", at: "2026-12-13T05:00:02.000Z" },
    ],
    reporterIpHash: "reporter-hash",
    reportedIpHash: "reported-hash",
    reportedIp: "203.0.113.20",
    status: "open",
    resolvedAt: null,
  };
}

test("email includes icebreakers and translations beside the original text", () => {
  const text = emailText({
    ...sample(),
    transcript: [
      {
        from: "icebreaker",
        text: "Do you like anime?",
        at: "2026-12-13T05:00:00.000Z",
        translatedText: "¿Te gusta el anime?",
        sourceLanguage: "en",
        targetLanguage: "es",
      },
      { from: "stranger", text: "hello <b>", at: "2026-12-13T05:00:02.000Z", translatedText: "hola <b>", sourceLanguage: "en", targetLanguage: "es" },
    ],
  });
  assert.match(text, /Icebreaker: Do you like anime\?/);
  assert.match(text, /Translated \(Spanish\): ¿Te gusta el anime\?/);
  assert.match(text, /Stranger: hello <b>/);
  assert.match(text, /Translated \(Spanish\): hola <b>/);
});

test("email is a no-op when it is not configured", async () => {
  let called = false;
  const mailer = createMailer({}, {
    fetchImpl: async () => {
      called = true;
      throw new Error("should not send");
    },
  });
  const result = await mailer.send(sample());
  assert.deepEqual(result, { sent: false, reason: "not_configured" });
  assert.equal(called, false);
});

test("incomplete email settings stay a no-op", async () => {
  const mailer = createMailer({ RESEND_API_KEY: "re_test", REPORT_TO_EMAIL: "owner@example.com" });
  const result = await mailer.send(sample());
  assert.equal(result.sent, false);
  assert.equal(result.reason, "not_configured");
});

test("Resend is used when configured and a failure does not throw", async () => {
  const calls: { url: string; auth: string; body: { subject?: string; text?: string; to?: string[] } }[] = [];
  const mailer = createMailer({
    RESEND_API_KEY: "re_test_key",
    REPORT_FROM_EMAIL: "Afar <reports@example.com>",
    REPORT_TO_EMAIL: "owner@example.com",
    SMTP_HOST: "127.0.0.1",
    SMTP_PORT: "1",
  }, {
    fetchImpl: async (input, init) => {
      const headers = init?.headers as Record<string, string>;
      calls.push({
        url: String(input),
        auth: headers.Authorization ?? "",
        body: JSON.parse(String(init?.body)) as { subject?: string; text?: string; to?: string[] },
      });
      return new Response("nope", { status: 500 });
    },
  });
  const failed = await mailer.send(sample());
  assert.equal(failed.sent, false);
  assert.equal(failed.reason, "failed");
  assert.equal(calls.length, 1);
  assert.equal(calls[0]?.url, "https://api.resend.com/emails");
  assert.equal(calls[0]?.auth, "Bearer re_test_key");
  assert.match(calls[0]?.body.subject ?? "", /Harassment/);
  assert.match(calls[0]?.body.text ?? "", /Offender IP: 203\.0\.113\.20/);
  assert.deepEqual(calls[0]?.body.to, ["owner@example.com"]);

  const okMailer = createMailer({
    RESEND_API_KEY: "re_test_key",
    REPORT_FROM_EMAIL: "reports@example.com",
    REPORT_TO_EMAIL: "owner@example.com",
  }, {
    fetchImpl: async () => new Response("{}", { status: 200 }),
  });
  const sent = await okMailer.send(sample());
  assert.deepEqual(sent, { sent: true });
});

test("SMTP delivers the report when Resend is not configured", async () => {
  const received: string[] = [];
  let mode: "cmd" | "data" = "cmd";
  let auth: "none" | "user" | "pass" = "none";
  let buffer = "";
  const server = net.createServer((socket) => {
    socket.write("220 ready\r\n");
    socket.on("data", (chunk) => {
      buffer += chunk.toString("utf8");
      if (mode === "data") {
        const end = buffer.indexOf("\r\n.\r\n");
        if (end < 0) return;
        received.push(buffer.slice(0, end));
        buffer = buffer.slice(end + 5);
        mode = "cmd";
        socket.write("250 ok\r\n");
        return;
      }
      while (buffer.includes("\r\n")) {
        const idx = buffer.indexOf("\r\n");
        const line = buffer.slice(0, idx);
        buffer = buffer.slice(idx + 2);
        const upper = line.toUpperCase();
        if (upper.startsWith("EHLO")) socket.write("250-hi\r\n250 AUTH LOGIN\r\n");
        else if (upper.startsWith("AUTH")) {
          auth = "user";
          socket.write("334 user\r\n");
        } else if (auth === "user") {
          auth = "pass";
          socket.write("334 pass\r\n");
        } else if (auth === "pass") {
          auth = "none";
          socket.write("235 ok\r\n");
        } else if (upper.startsWith("MAIL FROM")) socket.write("250 ok\r\n");
        else if (upper.startsWith("RCPT TO")) socket.write("250 ok\r\n");
        else if (upper === "DATA") {
          mode = "data";
          socket.write("354 go\r\n");
        } else if (upper.startsWith("QUIT")) {
          socket.write("221 bye\r\n");
          socket.end();
        } else socket.write("250 ok\r\n");
      }
    });
  });
  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("missing smtp port");
  try {
    const mailer = createMailer({
      SMTP_HOST: "127.0.0.1",
      SMTP_PORT: String(address.port),
      SMTP_USER: "afar",
      SMTP_PASS: "secret",
      SMTP_SECURE: "0",
      REPORT_FROM_EMAIL: "Afar <reports@example.com>",
      REPORT_TO_EMAIL: "owner@example.com",
    });
    const result = await mailer.send(sample());
    assert.deepEqual(result, { sent: true });
    assert.equal(received.length, 1);
    assert.match(received[0] ?? "", /Offender IP: 203\.0\.113\.20/);
    assert.match(received[0] ?? "", /Offender IP hash: reported-hash/);
    assert.match(received[0] ?? "", /Reporter: hello/);
    assert.match(received[0] ?? "", /Stranger: go away/);
    assert.match(emailText(sample()), /kept interrupting/);
  } finally {
    await new Promise<void>((resolve, reject) => {
      server.close((error) => (error ? reject(error) : resolve()));
    });
  }
});

import assert from "node:assert/strict";
import type { IncomingMessage } from "node:http";
import type { Socket } from "node:net";
import { test } from "node:test";
import { clientIp, normalizeIp } from "../src/net.ts";

function request(remoteAddress: string, headers: IncomingMessage["headers"] = {}): IncomingMessage {
  return {
    headers,
    socket: { remoteAddress } as Socket,
  } as IncomingMessage;
}

test("client addresses are normalized", () => {
  assert.equal(normalizeIp("::ffff:127.0.0.1"), "127.0.0.1");
  assert.equal(normalizeIp(" 203.0.113.4 "), "203.0.113.4");
});

test("TRUST_PROXY uses only the leftmost X-Forwarded-For address", () => {
  assert.equal(
    clientIp(request("127.0.0.1", { "x-forwarded-for": "198.51.100.77, 10.0.0.8, 10.0.0.9" }), true),
    "198.51.100.77",
  );
  assert.equal(
    clientIp(request("127.0.0.1", { "x-forwarded-for": "  203.0.113.9 , 10.1.1.1" }), true),
    "203.0.113.9",
  );
  assert.equal(
    clientIp(request("10.0.0.4", { "x-forwarded-for": ["198.51.100.14, 10.0.0.2", "10.0.0.3"] }), true),
    "198.51.100.14",
  );
  assert.equal(
    clientIp(request("127.0.0.1", { "x-forwarded-for": "::ffff:203.0.113.8" }), true),
    "203.0.113.8",
  );
  assert.equal(
    clientIp(request("10.0.0.4", { "x-forwarded-for": "2001:db8::20, 10.0.0.1" }), true),
    "2001:db8::20",
  );
});

test("an unusable forwarded address does not fall through to a proxy hop", () => {
  assert.equal(clientIp(request("127.0.0.1", { "x-forwarded-for": "unknown, 10.0.0.8" }), true), "127.0.0.1");
  assert.equal(clientIp(request("::ffff:127.0.0.1", {}), true), "127.0.0.1");
  assert.equal(clientIp(request("10.0.0.4", { "x-forwarded-for": "   " }), true), "10.0.0.4");
});

test("without TRUST_PROXY the socket address is used", () => {
  assert.equal(
    clientIp(request("::ffff:127.0.0.1", { "x-forwarded-for": "198.51.100.77, 10.0.0.8" }), false),
    "127.0.0.1",
  );
});

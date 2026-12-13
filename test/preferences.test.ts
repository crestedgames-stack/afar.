import assert from "node:assert/strict";
import { test } from "node:test";
import type { ServerMessage } from "../src/protocol.ts";
import { Sock, startTestServer } from "./support.ts";

function isConnected(message: ServerMessage): boolean {
  return message.type === "status" && message.state === "connected";
}

function isSearching(message: ServerMessage): boolean {
  return message.type === "status" && message.state === "searching";
}

async function closeAll(sockets: Sock[], closeServer: () => Promise<void>) {
  for (const socket of sockets) {
    if (socket.ws.readyState === socket.ws.OPEN) socket.close();
  }
  await closeServer();
}

test("an empty preference matches any country over the socket", async () => {
  const server = await startTestServer();
  const sockets: Sock[] = [];
  try {
    const health = await fetch(`${server.url}/health`);
    assert.deepEqual(await health.json(), { ok: true, connections: 0 });
    const a = new Sock(server.wsUrl);
    const b = new Sock(server.wsUrl);
    sockets.push(a, b);
    await a.opened();
    await b.opened();
    a.send({ type: "join", country: "JP", preferredCountries: [] });
    b.send({ type: "join", country: "BR" });
    const seenByJapan = await a.next(isConnected);
    const seenByBrazil = await b.next(isConnected);
    assert.equal(seenByJapan.type === "status" && seenByJapan.country, "BR");
    assert.equal(seenByJapan.type === "status" && seenByJapan.countryName, "Brazil");
    assert.equal(seenByBrazil.type === "status" && seenByBrazil.country, "JP");
    assert.equal(seenByBrazil.type === "status" && seenByBrazil.countryName, "Japan");
    const after = await fetch(`${server.url}/health`);
    const body = await after.json() as { ok: boolean; connections: number };
    assert.equal(body.ok, true);
    assert.equal(body.connections, 2);
  } finally {
    await closeAll(sockets, () => server.close());
  }
});

test("multi-country preferences match any selected country and ignore invalid duplicates", async () => {
  const server = await startTestServer();
  const sockets: Sock[] = [];
  try {
    const us = new Sock(server.wsUrl);
    const france = new Sock(server.wsUrl);
    const britain = new Sock(server.wsUrl);
    sockets.push(us, france, britain);
    await Promise.all(sockets.map((socket) => socket.opened()));
    us.send({ type: "join", country: "US", preferredCountries: ["CA", "GB", "CA", "UK", "NOPE"] });
    await us.next(isSearching);
    france.send({ type: "join", country: "FR", preferredCountries: [] });
    await france.next(isSearching);
    assert.equal(us.log.some(isConnected), false);
    britain.send({ type: "join", country: "GB", preferredCountries: ["US", "US"] });
    const seenByUs = await us.next(isConnected);
    const seenByBritain = await britain.next(isConnected);
    assert.equal(seenByUs.type === "status" && seenByUs.countryName, "United Kingdom");
    assert.equal(seenByBritain.type === "status" && seenByBritain.countryName, "United States");
    assert.equal(france.log.some(isConnected), false);
    us.send({ type: "typing", active: true });
    await britain.next((message) => message.type === "typing" && message.active);
    us.send({ type: "message", text: "from the states" });
    await britain.next((message) => message.type === "chat" && message.text === "from the states");
    us.send({ type: "skip" });
    await britain.next((message) => message.type === "system" && message.text === "Stranger disconnected");
  } finally {
    await closeAll(sockets, () => server.close());
  }
});

test("mutual compatibility refuses a one-sided preference, then matches the next compatible peer", async () => {
  const server = await startTestServer();
  const sockets: Sock[] = [];
  try {
    const us = new Sock(server.wsUrl);
    const canadaJapan = new Sock(server.wsUrl);
    const canadaUs = new Sock(server.wsUrl);
    sockets.push(us, canadaJapan, canadaUs);
    await Promise.all(sockets.map((socket) => socket.opened()));
    us.send({ type: "join", country: "US", preferredCountries: ["CA", "UK"] });
    await us.next(isSearching);
    canadaJapan.send({ type: "join", country: "CA", preferredCountries: ["JP"] });
    await canadaJapan.next(isSearching);
    assert.equal(us.log.some(isConnected), false);
    canadaUs.send({ type: "join", country: "CA", preferredCountries: ["US", "AU"] });
    const seenByUs = await us.next(isConnected);
    const seenByCanada = await canadaUs.next(isConnected);
    assert.equal(seenByUs.type === "status" && seenByUs.country, "CA");
    assert.equal(seenByCanada.type === "status" && seenByCanada.country, "US");
    assert.equal(canadaJapan.log.some(isConnected), false);
    await canadaJapan.next((message) => message.type === "system" && message.text === "Looking for a stranger…");
  } finally {
    await closeAll(sockets, () => server.close());
  }
});

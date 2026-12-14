import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import { test } from "node:test";
import { normalizeCountryCodes } from "../src/countries.ts";
import { Matchmaker } from "../src/matchmaker.ts";
import { QUESTIONS } from "../src/questions.ts";
import type { ReportInput, ServerMessage } from "../src/protocol.ts";

function harness(options?: {
  now?: () => number;
  typingIdleMs?: number;
  isBanned?: (ip: string) => boolean;
  onReport?: (report: ReportInput) => Promise<void>;
  reportsPerIpPerHour?: number;
  random?: () => number;
  questionCooldownMs?: number;
  translate?: (text: string, from: string, to: string) => Promise<{ text: string; translated: boolean }>;
  clientTranslate?: boolean;
}) {
  const logs = new Map<string, ServerMessage[]>();
  const mm = new Matchmaker({
    now: options?.now,
    typingIdleMs: options?.typingIdleMs,
    isBanned: options?.isBanned,
    onReport: options?.onReport ?? (async () => {}),
    reportsPerIpPerHour: options?.reportsPerIpPerHour,
    random: options?.random,
    questionCooldownMs: options?.questionCooldownMs,
    translate: options?.translate,
    clientTranslate: options?.clientTranslate,
  });
  function add(id: string, ip = `203.0.113.${id.length + 10}`) {
    logs.set(id, []);
    return mm.connect({ id, ip, ipHash: `hash:${ip}` }, (message) => {
      logs.get(id)?.push(message);
    });
  }
  return { mm, logs, add };
}

function systems(log: ServerMessage[] | undefined): string[] {
  return (log ?? []).flatMap((message) => message.type === "system" ? [message.text] : []);
}

function chats(log: ServerMessage[] | undefined): string[] {
  return (log ?? []).flatMap((message) => message.type === "chat" ? [message.text] : []);
}

test("matches people from different countries and shows each the other's country", () => {
  const { mm, logs, add } = harness();
  add("a");
  add("b");
  mm.join("a", "JP");
  mm.join("b", "CA");
  assert.equal(mm.inChat("a"), true);
  assert.equal(mm.inChat("b"), true);
  assert.equal(mm.waitingCount(), 0);
  const seenByJapan = logs.get("a")?.find((message) => message.type === "status" && message.state === "connected");
  const seenByCanada = logs.get("b")?.find((message) => message.type === "status" && message.state === "connected");
  assert.ok(seenByJapan && seenByJapan.type === "status");
  assert.ok(seenByCanada && seenByCanada.type === "status");
  assert.equal(seenByJapan.country, "CA");
  assert.equal(seenByJapan.countryName, "Canada");
  assert.equal(seenByCanada.country, "JP");
  assert.equal(seenByCanada.countryName, "Japan");
  assert.ok(systems(logs.get("a")).includes("Connected with a stranger · Canada"));
  assert.ok(systems(logs.get("b")).includes("Connected with a stranger · Japan"));
  mm.close();
});

test("a third person waits in the shared queue", () => {
  const { mm, add } = harness();
  add("a");
  add("b");
  add("c");
  mm.join("a", "JP");
  mm.join("b", "CA");
  mm.join("c", "FR");
  assert.equal(mm.inChat("a"), true);
  assert.equal(mm.inChat("b"), true);
  assert.equal(mm.isSearching("c"), true);
  assert.equal(mm.waitingCount(), 1);
  mm.close();
});

test("Anywhere is not a country and cannot join the queue", () => {
  const { mm, logs, add } = harness();
  add("a");
  mm.join("a", "ANY");
  assert.equal(mm.isSearching("a"), false);
  assert.equal(mm.waitingCount(), 0);
  assert.ok(logs.get("a")?.some((message) => message.type === "error" && message.code === "country"));
  mm.close();
});

test("skip requeues the skipper and tells the partner the stranger left", () => {
  const { mm, logs, add } = harness();
  add("a");
  add("b");
  add("d");
  mm.join("a", "CA");
  mm.join("b", "CA");
  const mark = logs.get("a")?.length ?? 0;
  mm.skip("a");
  const after = logs.get("a")?.slice(mark) ?? [];
  assert.deepEqual(after.map((message) => message.type === "status" ? message.state : message.type === "system" ? message.text : message.type), [
    "searching",
    "You disconnected",
    "Looking for a stranger…",
  ]);
  assert.equal(mm.isSearching("a"), true);
  assert.equal(mm.inChat("b"), false);
  assert.ok(systems(logs.get("b")).includes("Stranger disconnected"));
  const ended = [...(logs.get("b") ?? [])].reverse().find((message) => message.type === "status");
  assert.ok(ended && ended.type === "status" && ended.state === "ended" && ended.endReason === "partner");
  mm.join("d", "CA");
  assert.equal(mm.inChat("a"), true);
  assert.equal(mm.inChat("d"), true);
  assert.equal(mm.inChat("b"), false);
  mm.next("b");
  assert.equal(mm.isSearching("b"), true);
  assert.equal(mm.inChat("b"), false);
  mm.close();
});

test("next finds another stranger after the partner disconnects", () => {
  const { mm, logs, add } = harness();
  add("a");
  add("b");
  add("c");
  mm.join("a", "DE");
  mm.join("b", "DE");
  mm.disconnect("a");
  assert.ok(systems(logs.get("b")).includes("Stranger disconnected"));
  mm.join("c", "DE");
  assert.equal(mm.inChat("b"), false);
  assert.equal(mm.isSearching("c"), true);
  mm.next("b");
  assert.equal(mm.inChat("b"), true);
  assert.equal(mm.inChat("c"), true);
  mm.close();
});

test("disconnect removes a waiting user from the queue", () => {
  const { mm, add } = harness();
  add("a");
  add("b");
  mm.join("a", "CA");
  mm.disconnect("a");
  mm.join("b", "CA");
  assert.equal(mm.isSearching("b"), true);
  assert.equal(mm.inChat("b"), false);
  mm.close();
});

test("delivers text only to the partner and enforces length, plain text, and rate limits", () => {
  let now = 1_000_000;
  const { mm, logs, add } = harness({ now: () => now });
  add("a");
  add("b");
  mm.join("a", "CA");
  mm.join("b", "CA");
  mm.message("a", "hello");
  assert.deepEqual(chats(logs.get("b")), ["hello"]);
  assert.equal(logs.get("a")?.some((message) => message.type === "chat"), false);
  mm.message("a", `hel${"\u0000"}lo`);
  assert.deepEqual(chats(logs.get("b")), ["hello", "hello"]);
  mm.message("a", "x".repeat(501));
  assert.ok(logs.get("a")?.some((message) => message.type === "error" && message.code === "too_long"));
  assert.equal(chats(logs.get("b")).includes("x".repeat(501)), false);
  mm.message("a", "x".repeat(500));
  assert.equal(chats(logs.get("b")).at(-1), "x".repeat(500));
  for (let i = 0; i < 5; i += 1) mm.message("a", `m${i}`);
  mm.message("a", "overflow");
  assert.ok(logs.get("a")?.some((message) => message.type === "error" && message.code === "rate_limit"));
  assert.equal(chats(logs.get("b")).includes("overflow"), false);
  assert.equal(chats(logs.get("b")).length, 8);
  now += 10_001;
  mm.message("a", "after");
  assert.equal(chats(logs.get("b")).at(-1), "after");
  mm.close();
});

test("typing indicator turns off on stop, on timeout, and on disconnect", async () => {
  const { mm, logs, add } = harness({ typingIdleMs: 30 });
  add("a");
  add("b");
  mm.join("a", "CA");
  mm.join("b", "CA");
  mm.typing("a", true);
  mm.typing("a", true);
  const trues = logs.get("b")?.filter((message) => message.type === "typing" && message.active);
  assert.equal(trues?.length, 1);
  mm.typing("a", false);
  const last = logs.get("b")?.at(-1);
  assert.ok(last && last.type === "typing" && last.active === false);
  const mark = logs.get("b")?.length ?? 0;
  mm.typing("a", true);
  await delay(50);
  const tail = logs.get("b")?.slice(mark) ?? [];
  const lastTyping = [...tail].reverse().find((message) => message.type === "typing");
  assert.ok(lastTyping && lastTyping.type === "typing" && lastTyping.active === false);
  mm.typing("a", true);
  mm.disconnect("a");
  await delay(50);
  const gone = logs.get("b") ?? [];
  const idx = gone.findIndex((message) => message.type === "system" && message.text === "Stranger disconnected");
  assert.equal(gone.slice(idx + 1).some((message) => message.type === "typing"), false);
  mm.close();
});

test("a report saves the peer IP and transcript, then ends the chat", async () => {
  const saved: ReportInput[] = [];
  const { mm, logs, add } = harness({
    onReport: async (report) => {
      saved.push(report);
    },
  });
  add("a", "203.0.113.10");
  add("b", "203.0.113.20");
  mm.join("a", "JP");
  mm.join("b", "CA");
  mm.message("a", "hello <b>there</b>");
  mm.message("b", "hi");
  await mm.report("a", "harassment", "kept interrupting");
  assert.equal(saved.length, 1);
  const report = saved[0];
  assert.ok(report);
  assert.equal(report.reason, "harassment");
  assert.equal(report.note, "kept interrupting");
  assert.equal(report.reporterCountry, "JP");
  assert.equal(report.reporterCountryName, "Japan");
  assert.equal(report.reportedCountry, "CA");
  assert.equal(report.reportedCountryName, "Canada");
  assert.equal(report.reportedIp, "203.0.113.20");
  assert.equal(report.reportedIpHash, "hash:203.0.113.20");
  assert.equal(report.reporterIpHash, "hash:203.0.113.10");
  assert.equal(report.transcript[0]?.from, "icebreaker");
  assert.ok(QUESTIONS.includes(report.transcript[0]?.text ?? ""));
  assert.equal(report.transcript[0]?.translatedText, undefined);
  assert.deepEqual(report.transcript.slice(1).map((line) => `${line.from}:${line.text}`), [
    "reporter:hello <b>there</b>",
    "stranger:hi",
  ]);
  assert.ok(systems(logs.get("a")).includes("Report sent. This chat has ended."));
  assert.ok(logs.get("a")?.some((message) => message.type === "report_received"));
  assert.ok(systems(logs.get("b")).includes("Stranger disconnected"));
  assert.equal(mm.inChat("a"), false);
  assert.equal(mm.inChat("b"), false);
  assert.equal(mm.isSearching("a"), false);
  await mm.report("b", "spam", "");
  assert.equal(saved.length, 2);
  assert.equal(saved[1]?.reportedIp, "203.0.113.10");
  assert.equal(saved[1]?.reporterCountry, "CA");
  assert.equal(saved[1]?.reportedCountry, "JP");
  assert.ok(systems(logs.get("b")).includes("Report sent. Thank you."));
  mm.close();
});

test("a failed save leaves the chat open so the report can be retried", async () => {
  let fail = true;
  const { mm, logs, add } = harness({
    onReport: async () => {
      if (fail) throw new Error("disk full");
    },
  });
  add("a", "203.0.113.10");
  add("b", "203.0.113.20");
  mm.join("a", "MX");
  mm.join("b", "MX");
  await mm.report("a", "other", "note");
  assert.equal(mm.inChat("a"), true);
  assert.ok(logs.get("a")?.some((message) => message.type === "error" && message.code === "report_failed"));
  fail = false;
  await mm.report("a", "other", "note");
  assert.equal(mm.inChat("a"), false);
  assert.ok(logs.get("a")?.some((message) => message.type === "report_received"));
  mm.close();
});

test("report submissions are rate limited per IP", async () => {
  const { mm, logs, add } = harness({ reportsPerIpPerHour: 1 });
  add("a", "198.51.100.8");
  add("b", "198.51.100.9");
  mm.join("a", "BR");
  mm.join("b", "BR");
  await mm.report("a", "spam", "");
  mm.next("a");
  mm.next("b");
  assert.equal(mm.inChat("a"), true);
  await mm.report("a", "spam", "");
  assert.equal(mm.inChat("a"), true);
  assert.ok(logs.get("a")?.some((message) => message.type === "error" && message.code === "report_limit"));
  mm.close();
});

test("a banned IP is refused before it can wait or match", () => {
  const { mm, logs, add } = harness({ isBanned: (ip) => ip === "198.51.100.4" });
  const result = add("a", "198.51.100.4");
  assert.equal(result.banned, true);
  assert.ok(logs.get("a")?.some((message) => message.type === "banned"));
  mm.join("a", "CA");
  assert.equal(mm.waitingCount(), 0);
  add("b", "198.51.100.5");
  mm.join("b", "CA");
  assert.equal(mm.isSearching("b"), true);
  mm.close();
});

test("joining twice does not create a second queue entry", () => {
  const { mm, logs, add } = harness();
  add("a");
  mm.join("a", "not-a-country");
  assert.ok(logs.get("a")?.some((message) => message.type === "error" && message.code === "country"));
  mm.join("a", "CA");
  mm.join("a", "CA");
  assert.equal(mm.waitingCount(), 1);
  mm.leave("a");
  assert.equal(mm.waitingCount(), 0);
  mm.close();
});

test("normalizeCountryCodes keeps valid codes and drops invalid duplicates", () => {
  assert.deepEqual(normalizeCountryCodes(undefined), []);
  assert.deepEqual(normalizeCountryCodes("CA"), []);
  assert.deepEqual(
    normalizeCountryCodes(["CA", "ca", "UK", "CA", "JP", "NOPE", 4, null, "GB"]),
    ["CA", "JP", "GB"],
  );
});

test("an empty preference matches any country", () => {
  const { mm, logs, add } = harness();
  add("a");
  add("b");
  mm.join("a", "JP", []);
  mm.join("b", "BR");
  assert.equal(mm.inChat("a"), true);
  assert.equal(mm.inChat("b"), true);
  const seenByJapan = logs.get("a")?.find((message) => message.type === "status" && message.state === "connected");
  const seenByBrazil = logs.get("b")?.find((message) => message.type === "status" && message.state === "connected");
  assert.ok(seenByJapan && seenByJapan.type === "status" && seenByJapan.country === "BR");
  assert.ok(seenByBrazil && seenByBrazil.type === "status" && seenByBrazil.country === "JP");
  assert.ok(systems(logs.get("a")).includes("Connected with a stranger · Brazil"));
  mm.close();
});

test("a multi-country preference matches any selected country", () => {
  const canada = harness();
  canada.add("a");
  canada.add("b");
  canada.mm.join("a", "US", ["CA", "GB"]);
  canada.mm.join("b", "CA", []);
  assert.equal(canada.mm.inChat("a"), true);
  assert.equal(canada.mm.inChat("b"), true);
  canada.mm.close();

  const britain = harness();
  britain.add("a");
  britain.add("b");
  britain.add("c");
  britain.mm.join("a", "US", ["CA", "GB"]);
  britain.mm.join("b", "FR", []);
  assert.equal(britain.mm.inChat("a"), false);
  assert.equal(britain.mm.isSearching("b"), true);
  britain.mm.join("c", "GB", ["US"]);
  assert.equal(britain.mm.inChat("a"), true);
  assert.equal(britain.mm.inChat("c"), true);
  assert.equal(britain.mm.isSearching("b"), true);
  const seen = britain.logs.get("a")?.find((message) => message.type === "status" && message.state === "connected");
  assert.ok(seen && seen.type === "status" && seen.country === "GB" && seen.countryName === "United Kingdom");
  britain.mm.close();
});

test("mutual compatibility skips someone who does not accept you, then matches the first person who does", () => {
  const { mm, logs, add } = harness();
  add("a");
  add("b");
  add("c");
  mm.join("a", "US", ["CA", "UK"]);
  mm.join("b", "CA", ["JP"]);
  assert.equal(mm.inChat("a"), false);
  assert.equal(mm.inChat("b"), false);
  assert.equal(mm.isSearching("a"), true);
  assert.equal(mm.isSearching("b"), true);
  assert.equal(mm.waitingCount(), 2);
  mm.join("c", "CA", ["US", "AU"]);
  assert.equal(mm.inChat("a"), true);
  assert.equal(mm.inChat("c"), true);
  assert.equal(mm.isSearching("b"), true);
  assert.equal(mm.waitingCount(), 1);
  const seenByUs = logs.get("a")?.find((message) => message.type === "status" && message.state === "connected");
  const seenByCanada = logs.get("c")?.find((message) => message.type === "status" && message.state === "connected");
  assert.ok(seenByUs && seenByUs.type === "status" && seenByUs.country === "CA" && seenByUs.countryName === "Canada");
  assert.ok(seenByCanada && seenByCanada.type === "status" && seenByCanada.country === "US" && seenByCanada.countryName === "United States");
  mm.close();
});

test("the first compatible waiter wins and earlier incompatible waiters stay in line", () => {
  const { mm, add } = harness();
  add("a");
  add("b");
  add("c");
  mm.join("a", "FR", []);
  mm.join("b", "CA", ["US"]);
  mm.join("c", "US", ["CA", "GB"]);
  assert.equal(mm.isSearching("a"), true);
  assert.equal(mm.inChat("b"), true);
  assert.equal(mm.inChat("c"), true);
  assert.equal(mm.waitingCount(), 1);
  mm.close();
});

test("invalid and duplicate preferred countries are ignored", () => {
  const { mm, logs, add } = harness();
  add("a");
  add("b");
  add("c");
  mm.join("a", "US", ["CA", "CA", "UK", "nope", "JP", "JP", 4, null, "CA"]);
  mm.join("b", "DE", ["US"]);
  assert.equal(mm.inChat("a"), false);
  assert.equal(mm.isSearching("b"), true);
  assert.equal(logs.get("a")?.some((message) => message.type === "error"), false);
  mm.join("c", "JP", ["US", "US", "ZZ"]);
  assert.equal(mm.inChat("a"), true);
  assert.equal(mm.inChat("c"), true);
  assert.equal(mm.isSearching("b"), true);
  mm.close();
});

test("a preference list of only invalid codes is treated as anywhere", () => {
  const { mm, add } = harness();
  add("a");
  add("b");
  mm.join("a", "US", ["UK", "NOPE", "UK"]);
  mm.join("b", "FR", []);
  assert.equal(mm.inChat("a"), true);
  assert.equal(mm.inChat("b"), true);
  mm.close();
});

test("repeating the same preference does not enqueue twice, and changing it can match", () => {
  const { mm, logs, add } = harness();
  add("a");
  add("b");
  mm.join("b", "CA", []);
  mm.join("a", "US", ["JP"]);
  assert.equal(mm.inChat("a"), false);
  const mark = logs.get("a")?.length ?? 0;
  mm.join("a", "US", ["JP", "JP"]);
  assert.equal(logs.get("a")?.length, mark);
  assert.equal(mm.waitingCount(), 2);
  mm.join("a", "US", ["CA"]);
  assert.equal(mm.inChat("a"), true);
  assert.equal(mm.inChat("b"), true);
  mm.close();
});

test("skip keeps the country preference for the next search", () => {
  const { mm, add } = harness();
  add("a");
  add("b");
  add("c");
  add("d");
  mm.join("a", "US", ["CA"]);
  mm.join("b", "CA", ["US"]);
  assert.equal(mm.inChat("a"), true);
  mm.skip("a");
  assert.equal(mm.isSearching("a"), true);
  mm.join("c", "FR", []);
  assert.equal(mm.inChat("a"), false);
  assert.equal(mm.isSearching("c"), true);
  mm.join("d", "CA", ["US"]);
  assert.equal(mm.inChat("a"), true);
  assert.equal(mm.inChat("d"), true);
  assert.equal(mm.isSearching("c"), true);
  mm.close();
});

function iceTexts(log: ServerMessage[] | undefined): string[] {
  return (log ?? []).flatMap((message) => message.type === "icebreaker" ? [message.text] : []);
}

test("both peers get the same opening icebreaker and later questions stay in sync", () => {
  const { mm, logs, add } = harness({ random: () => 0, questionCooldownMs: 0 });
  add("a");
  add("b");
  mm.nextQuestion("a");
  assert.deepEqual(iceTexts(logs.get("a")), []);
  mm.join("a", "JP");
  mm.join("b", "CA");
  assert.deepEqual(iceTexts(logs.get("a")), [QUESTIONS[0]]);
  assert.deepEqual(iceTexts(logs.get("b")), [QUESTIONS[0]]);
  const label = logs.get("a")?.find((message) => message.type === "icebreaker");
  assert.ok(label && label.type === "icebreaker" && label.label === "Icebreaker");
  for (let i = 0; i < QUESTIONS.length - 1; i += 1) mm.nextQuestion(i % 2 === 0 ? "a" : "b");
  const all = iceTexts(logs.get("a"));
  assert.equal(all.length, QUESTIONS.length);
  assert.equal(new Set(all).size, QUESTIONS.length);
  assert.deepEqual(all, iceTexts(logs.get("b")));
  const previous = all.at(-1);
  mm.nextQuestion("b");
  const cycled = iceTexts(logs.get("a")).at(-1);
  assert.notEqual(cycled, previous);
  assert.equal(cycled, iceTexts(logs.get("b")).at(-1));
  const fresh = logs.get("b")?.filter((message) => message.type === "icebreaker").at(-1);
  assert.ok(fresh && fresh.type === "icebreaker" && fresh.label === "New question");
  mm.close();
});

test("next_question is ignored during the room cooldown", () => {
  let now = 5_000;
  const { mm, logs, add } = harness({ now: () => now, random: () => 0, questionCooldownMs: 3_000 });
  add("a");
  add("b");
  mm.join("a", "FR");
  mm.join("b", "DE");
  assert.equal(iceTexts(logs.get("a")).length, 1);
  mm.nextQuestion("a");
  mm.nextQuestion("b");
  assert.equal(iceTexts(logs.get("a")).length, 1);
  assert.equal(iceTexts(logs.get("b")).length, 1);
  now += 3_000;
  mm.nextQuestion("b");
  assert.equal(iceTexts(logs.get("a")).length, 2);
  assert.notEqual(iceTexts(logs.get("a"))[0], iceTexts(logs.get("a"))[1]);
  assert.deepEqual(iceTexts(logs.get("a")), iceTexts(logs.get("b")));
  now += 1_000;
  mm.nextQuestion("a");
  assert.equal(iceTexts(logs.get("a")).length, 2);
  now += 2_000;
  mm.nextQuestion("a");
  assert.equal(iceTexts(logs.get("a")).length, 3);
  mm.close();
});

test("translations are delivered to the other language and reports keep both texts", async () => {
  const calls: string[] = [];
  const saved: ReportInput[] = [];
  const { mm, logs, add } = harness({
    questionCooldownMs: 0,
    random: () => 0,
    translate: async (text, from, to) => {
      calls.push(`${from}:${to}:${text}`);
      if (text === "boom") throw new Error("translator down");
      return { text: `${to}:${text}`, translated: true };
    },
    onReport: async (report) => {
      saved.push(report);
    },
  });
  add("a");
  add("b");
  mm.join("a", "US", [], "en", true);
  mm.join("b", "MX", [], "es", true);
  await mm.idle();
  const openingA = logs.get("a")?.find((message) => message.type === "icebreaker");
  const openingB = logs.get("b")?.find((message) => message.type === "icebreaker");
  assert.ok(openingA && openingA.type === "icebreaker");
  assert.ok(openingB && openingB.type === "icebreaker");
  assert.equal(openingA.text, openingB.text);
  assert.equal(openingA.translatedText, undefined);
  assert.equal(openingB.translatedText, `es:${QUESTIONS[0]}`);
  assert.equal(calls.filter((call) => call.startsWith("en:es:")).length, 1);

  mm.message("a", "hello");
  await mm.idle();
  const translated = logs.get("b")?.find((message) => message.type === "chat");
  assert.ok(translated && translated.type === "chat");
  assert.equal(translated.text, "hello");
  assert.equal(translated.originalText, "hello");
  assert.equal(translated.translatedText, "es:hello");
  assert.equal(translated.sourceLanguage, "en");
  assert.equal(logs.get("a")?.some((message) => message.type === "error"), false);

  mm.setAutoTranslate("b", false);
  mm.message("a", "plain");
  await mm.idle();
  const plain = logs.get("b")?.filter((message) => message.type === "chat").at(-1);
  assert.ok(plain && plain.type === "chat" && plain.text === "plain" && plain.translatedText === undefined);

  mm.setAutoTranslate("b", true);
  mm.message("a", "boom");
  await mm.idle();
  const failed = logs.get("b")?.filter((message) => message.type === "chat").at(-1);
  assert.ok(failed && failed.type === "chat" && failed.text === "boom" && failed.translatedText === undefined);
  assert.equal(logs.get("a")?.some((message) => message.type === "error"), false);
  assert.equal(logs.get("b")?.some((message) => message.type === "error"), false);

  mm.message("b", "hola");
  await mm.idle();
  const back = logs.get("a")?.find((message) => message.type === "chat");
  assert.ok(back && back.type === "chat" && back.translatedText === "en:hola");

  await mm.report("a", "spam", "");
  const report = saved[0];
  assert.ok(report);
  assert.equal(report.transcript[0]?.from, "icebreaker");
  assert.equal(report.transcript[0]?.text, QUESTIONS[0]);
  assert.equal(report.transcript[0]?.translatedText, undefined);
  assert.equal(report.transcript.some((line) => line.from === "reporter" && line.text === "hello" && line.translatedText === "es:hello" && line.targetLanguage === "es"), true);
  assert.equal(report.transcript.some((line) => line.from === "stranger" && line.text === "hola" && line.translatedText === "en:hola"), true);
  assert.equal(report.transcript.some((line) => line.text === "plain" && line.translatedText), false);
  mm.close();
});

test("client translation relays both languages and does not call the server translator", () => {
  let calls = 0;
  const { mm, logs, add } = harness({
    questionCooldownMs: 0,
    random: () => 0,
    clientTranslate: true,
    translate: async () => {
      calls += 1;
      return { text: "should-not-run", translated: true };
    },
  });
  add("a");
  add("b");
  mm.join("a", "US", [], "en", true);
  mm.join("b", "MX", [], "es", true);
  const statusB = logs.get("b")?.find((message) => message.type === "status" && message.state === "connected");
  assert.ok(statusB && statusB.type === "status" && statusB.clientTranslate === true);

  const openingA = logs.get("a")?.find((message) => message.type === "icebreaker");
  const openingB = logs.get("b")?.find((message) => message.type === "icebreaker");
  assert.ok(openingA && openingA.type === "icebreaker");
  assert.ok(openingB && openingB.type === "icebreaker");
  assert.equal(openingA.text, QUESTIONS[0]);
  assert.equal(openingB.text, QUESTIONS[0]);
  assert.equal(openingA.translatedText, undefined);
  assert.equal(openingA.clientTranslate, false);
  assert.equal(openingA.sourceLanguage, "en");
  assert.equal(openingA.targetLanguage, "en");
  assert.equal(openingB.translatedText, undefined);
  assert.equal(openingB.clientTranslate, true);
  assert.equal(openingB.sourceLanguage, "en");
  assert.equal(openingB.targetLanguage, "es");

  mm.message("a", "hello");
  const toSpanish = logs.get("b")?.find((message) => message.type === "chat");
  assert.ok(toSpanish && toSpanish.type === "chat");
  assert.equal(toSpanish.text, "hello");
  assert.equal(toSpanish.originalText, "hello");
  assert.equal(toSpanish.translatedText, undefined);
  assert.equal(toSpanish.sourceLanguage, "en");
  assert.equal(toSpanish.targetLanguage, "es");
  assert.equal(toSpanish.clientTranslate, true);

  mm.message("b", "hola");
  const toEnglish = logs.get("a")?.find((message) => message.type === "chat");
  assert.ok(toEnglish && toEnglish.type === "chat");
  assert.equal(toEnglish.sourceLanguage, "es");
  assert.equal(toEnglish.targetLanguage, "en");
  assert.equal(toEnglish.clientTranslate, true);
  assert.equal(toEnglish.translatedText, undefined);

  mm.setAutoTranslate("b", false);
  mm.nextQuestion("a");
  const quiet = logs.get("b")?.filter((message) => message.type === "icebreaker").at(-1);
  assert.ok(quiet && quiet.type === "icebreaker");
  assert.equal(quiet.clientTranslate, false);
  assert.equal(quiet.sourceLanguage, "en");
  assert.equal(quiet.targetLanguage, "es");
  mm.message("a", "plain");
  const plain = logs.get("b")?.filter((message) => message.type === "chat").at(-1);
  assert.ok(plain && plain.type === "chat");
  assert.equal(plain.text, "plain");
  assert.equal(plain.clientTranslate, false);
  assert.equal(plain.sourceLanguage, "en");
  assert.equal(plain.targetLanguage, "es");
  assert.equal(plain.translatedText, undefined);
  assert.equal(calls, 0);
  mm.close();
});

test("people who share a language still receive the English icebreaker for the browser", () => {
  const { mm, logs, add } = harness({ random: () => 0, clientTranslate: true });
  add("a");
  add("b");
  mm.join("a", "MX", [], "es", true);
  mm.join("b", "ES", [], "es", true);
  const openingA = logs.get("a")?.find((message) => message.type === "icebreaker");
  const openingB = logs.get("b")?.find((message) => message.type === "icebreaker");
  assert.ok(openingA && openingA.type === "icebreaker" && openingA.clientTranslate === true);
  assert.ok(openingB && openingB.type === "icebreaker" && openingB.targetLanguage === "es");
  assert.equal(openingA.text, openingB.text);
  assert.equal(openingA.translatedText, undefined);
  mm.message("a", "hola");
  const echoed = logs.get("b")?.find((message) => message.type === "chat");
  assert.ok(echoed && echoed.type === "chat");
  assert.equal(echoed.text, "hola");
  assert.equal(echoed.clientTranslate, false);
  assert.equal(echoed.sourceLanguage, "es");
  assert.equal(echoed.targetLanguage, "es");
  assert.equal(echoed.translatedText, undefined);
  mm.close();
});

import assert from "node:assert/strict";
import { test } from "node:test";
import { QUESTIONS, pickIcebreaker } from "../src/questions.ts";

const REQUIRED = [
  "Do you like anime? If so, what's one you'd recommend?",
  "Do you prefer PC gaming or console gaming?",
  "What's your favorite social media app right now?",
  "What's a funny story or mildly embarrassing moment you can laugh about now?",
];

test("the icebreaker deck has at least 60 unique non-empty questions", () => {
  assert.ok(QUESTIONS.length >= 60);
  assert.equal(new Set(QUESTIONS).size, QUESTIONS.length);
  for (const question of QUESTIONS) {
    assert.equal(typeof question, "string");
    assert.ok(question.length > 0);
    assert.equal(question.trim(), question);
    assert.match(question, /\p{L}/u);
  }
  for (const question of REQUIRED) assert.ok(QUESTIONS.includes(question));
});

test("pickIcebreaker avoids repeats until the deck cycles, then skips the previous question", () => {
  let used = new Set<string>();
  let previous: string | null = null;
  const seen: string[] = [];
  for (let i = 0; i < QUESTIONS.length; i += 1) {
    const before = new Set(used);
    const picked = pickIcebreaker(used, previous, () => 0);
    assert.equal(used.size, before.size);
    assert.equal(before.has(picked.text), false);
    seen.push(picked.text);
    used = picked.used;
    previous = picked.text;
  }
  assert.equal(new Set(seen).size, QUESTIONS.length);
  assert.equal(used.size, QUESTIONS.length);
  const cycled = pickIcebreaker(used, previous, () => 0);
  assert.notEqual(cycled.text, previous);
  assert.equal(cycled.used.size, 1);
  assert.equal(cycled.used.has(cycled.text), true);
  const again = pickIcebreaker(cycled.used, cycled.text, () => 0);
  assert.notEqual(again.text, cycled.text);
});

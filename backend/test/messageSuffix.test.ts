import { test } from "node:test";
import assert from "node:assert/strict";
import { applySuffix, INVISIBLE_CHARS, INVISIBLE_SEPARATOR } from "../src/services/messageSuffix.js";

const inv = { appendSuffix: true, suffixType: "invisible" as const, suffixLength: 4 };

test("invisible suffix starts with three spaces so a closing format marker keeps working", () => {
  for (let i = 0; i < 50; i++) {
    const out = applySuffix("בדיקת *פוסט3*", inv);
    assert.ok(out.startsWith("בדיקת *פוסט3*   "));
    const hidden = out.slice("בדיקת *פוסט3*".length + INVISIBLE_SEPARATOR.length);
    assert.equal([...hidden].length, 4);
    for (const c of hidden) assert.ok(INVISIBLE_CHARS.includes(c));
  }
});

test("U+200C right after the marker can no longer happen", () => {
  const out = applySuffix("*x*", inv, () => 0.2); // index 1 = U+200C
  assert.equal(out, "*x*   ‌‌‌‌");
});

test("no suffix when disabled; hex suffix unchanged", () => {
  assert.equal(applySuffix("*x*", { ...inv, appendSuffix: false }), "*x*");
  assert.match(applySuffix("*x*", { ...inv, suffixType: "hex" }), /^\*x\* \[[0-9a-f]{4}\]$/);
});

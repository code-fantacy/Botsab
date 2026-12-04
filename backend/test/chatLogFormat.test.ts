import { test } from "node:test";
import assert from "node:assert/strict";
import {
  advanceStatus,
  csvField,
  describeContent,
  describeRequestBody,
  escapeLike,
  mediaNameFromUrl,
  phoneFromJid,
  statusFromWa,
  toEpochSeconds,
} from "../src/services/chatLogFormat.js";

test("describeContent: text, media and captions", () => {
  assert.deepEqual(describeContent({ text: "שלום" }), { type: "text", content: "שלום", mediaName: null });
  assert.deepEqual(
    describeContent({ image: { url: "https://cdn.example.com/a/weekend%20sale.jpg?x=1" }, caption: "Sale" }),
    { type: "image", content: "Sale", mediaName: "weekend sale.jpg" }
  );
  assert.deepEqual(
    describeContent({ document: { url: "https://x.test/f" }, fileName: "price-list.pdf", mimetype: "application/pdf" }),
    { type: "document", content: "price-list.pdf", mediaName: "price-list.pdf" }
  );
  assert.deepEqual(describeContent({ video: Buffer.from("x"), caption: "" }), { type: "video", content: null, mediaName: null });
  assert.deepEqual(describeContent({ audio: { url: "https://x.test/v.ogg" }, ptt: true }), { type: "audio", content: null, mediaName: "v.ogg" });
});

test("describeContent: reactions, edits and deletes are not new messages", () => {
  assert.equal(describeContent({ react: { text: "👍", key: { id: "1" } } }), null);
  assert.equal(describeContent({ text: "fixed", edit: { id: "1" } }), null);
  assert.equal(describeContent({ delete: { id: "1" } }), null);
  assert.equal(describeContent(null), null);
});

test("describeRequestBody: failed sends keep what was asked for", () => {
  assert.deepEqual(describeRequestBody({ type: "text", to: "1@s.whatsapp.net", text: "hi" }), { type: "text", content: "hi", mediaName: null });
  assert.deepEqual(describeRequestBody({ type: "image", fileId: "uploads/abc.jpg", caption: "c" }), { type: "image", content: "c", mediaName: "abc.jpg" });
  assert.deepEqual(describeRequestBody({ type: "document", url: "https://x.test/a.pdf", filename: "b.pdf" }), { type: "document", content: "b.pdf", mediaName: "b.pdf" });
  assert.equal(describeRequestBody({ to: "x" }), null);
});

test("status helpers", () => {
  assert.equal(statusFromWa(2), null);
  assert.equal(statusFromWa(3), "delivered");
  assert.equal(statusFromWa(4), "read");
  assert.equal(statusFromWa(5), "read");
  assert.equal(advanceStatus("sent", "delivered"), "delivered");
  assert.equal(advanceStatus("read", "delivered"), "read");
  assert.equal(advanceStatus("failed", "read"), "failed");
});

test("toEpochSeconds handles numbers and Long-like values", () => {
  assert.equal(toEpochSeconds(1733300000), 1733300000);
  assert.equal(toEpochSeconds({ toNumber: () => 1733300001 }), 1733300001);
  assert.equal(toEpochSeconds(0), null);
  assert.equal(toEpochSeconds(undefined), null);
});

test("misc formatting", () => {
  assert.equal(phoneFromJid("972524183307:12@s.whatsapp.net"), "972524183307");
  assert.equal(phoneFromJid("1234@lid"), null);
  assert.equal(mediaNameFromUrl("not a url"), null);
  assert.equal(escapeLike("50%_a\\b"), "50\\%\\_a\\\\b");
  assert.equal(csvField('a "b", c'), '"a ""b"", c"');
  assert.equal(csvField("=SUM(A1)"), "'=SUM(A1)");
  assert.equal(csvField(null), "");
});

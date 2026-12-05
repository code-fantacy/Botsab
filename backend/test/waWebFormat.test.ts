import { test } from "node:test";
import assert from "node:assert/strict";
import { proto } from "@whiskeysockets/baileys";
import {
  advanceWaStatus,
  describeWaContent,
  downloadName,
  fmtDuration,
  groupStatus,
  previewText,
  protocolAction,
  unwrap,
  waStatus,
  editBlockReason,
  deleteBlockReason,
  everyoneBlockReason,
} from "../src/services/waWebFormat.js";

test("describeWaContent: text and extended text", () => {
  assert.deepEqual(describeWaContent({ conversation: "שלום" }), { type: "text", text: "שלום", media: null, thumb: null, downloadable: false });
  assert.equal(describeWaContent({ extendedTextMessage: { text: "link https://x.y" } })?.text, "link https://x.y");
});

test("describeWaContent: media keeps caption, metadata and preview", () => {
  const img = describeWaContent({
    imageMessage: { caption: "Event", mimetype: "image/jpeg", fileLength: 2048, width: 800, height: 600, jpegThumbnail: new Uint8Array([1, 2, 3]) },
  });
  assert.equal(img?.type, "image");
  assert.equal(img?.text, "Event");
  assert.equal(img?.thumb, Buffer.from([1, 2, 3]).toString("base64"));
  assert.equal(img?.downloadable, true);
  assert.deepEqual(img?.media, { mimetype: "image/jpeg", fileName: null, size: 2048, width: 800, height: 600 });

  const voice = describeWaContent({ audioMessage: { ptt: true, seconds: 42, mimetype: "audio/ogg; codecs=opus" } });
  assert.equal(voice?.type, "voice");
  assert.equal(voice?.media?.seconds, 42);
  assert.equal(describeWaContent({ audioMessage: { ptt: false } })?.type, "audio");

  const doc = describeWaContent({ documentWithCaptionMessage: { message: { documentMessage: { fileName: "invoice.pdf", caption: "Nov" } } } });
  assert.equal(doc?.type, "document");
  assert.equal(doc?.media?.fileName, "invoice.pdf");
  assert.equal(doc?.text, "Nov");
});

test("describeWaContent: wrappers, skipped and other kinds", () => {
  assert.equal(describeWaContent({ ephemeralMessage: { message: { conversation: "hi" } } })?.text, "hi");
  assert.equal(describeWaContent({ viewOnceMessageV2: { message: { imageMessage: {} } } })?.type, "image");
  assert.equal(describeWaContent({ reactionMessage: { text: "👍" } }), null);
  assert.equal(describeWaContent({ senderKeyDistributionMessage: {}, messageContextInfo: {} }), null);
  assert.equal(describeWaContent({ protocolMessage: { type: 0 } }), null);
  assert.equal(describeWaContent(null), null);
  assert.equal(describeWaContent({ locationMessage: { degreesLatitude: 32.1, degreesLongitude: 34.8, name: "Office" } })?.text, "Office · 32.10000,34.80000");
  assert.equal(describeWaContent({ contactMessage: { displayName: "Dana" } })?.text, "Dana");
  assert.equal(describeWaContent({ pollCreationMessageV3: { name: "When?", options: [{ optionName: "Mon" }, { optionName: "Tue" }] } })?.text, "When?\n• Mon\n• Tue");
  assert.deepEqual(describeWaContent({ buttonsMessage: { contentText: "Choose" } })?.type, "other");
});

test("protocolAction: delete and edit", () => {
  assert.deepEqual(protocolAction({ protocolMessage: { type: 0, key: { id: "A1" } } }), { kind: "revoke", id: "A1" });
  assert.deepEqual(
    protocolAction({ protocolMessage: { type: 14, key: { id: "A2" }, editedMessage: { conversation: "fixed" } } }),
    { kind: "edit", id: "A2", content: { conversation: "fixed" } }
  );
  assert.equal(protocolAction({ protocolMessage: { type: 3, key: { id: "A3" } } }), null);
  assert.equal(protocolAction({ conversation: "x" }), null);
});

test("unwrap stops at real content", () => {
  assert.deepEqual(unwrap({ conversation: "x" }), { conversation: "x" });
});

test("status mapping and ordering", () => {
  assert.equal(waStatus(1), "pending");
  assert.equal(waStatus(2), "sent");
  assert.equal(waStatus(3), "delivered");
  assert.equal(waStatus(4), "read");
  assert.equal(waStatus(5), "read");
  assert.equal(waStatus(0), null);
  assert.equal(advanceWaStatus("read", "delivered"), "read");
  assert.equal(advanceWaStatus("sent", "delivered"), "delivered");
  assert.equal(advanceWaStatus(null, "sent"), "sent");
  assert.equal(advanceWaStatus("sent", null), "sent");
});

test("groupStatus: blue only when every member read", () => {
  assert.equal(groupStatus(3, 3, 3), "read");
  assert.equal(groupStatus(3, 3, 2), "delivered");
  assert.equal(groupStatus(3, 2, 2), "sent");
  assert.equal(groupStatus(null, 5, 5), "sent");
});

test("previewText and file names", () => {
  assert.equal(previewText("text", "line1\nline2", null), "line1");
  assert.equal(previewText("image", "Event", null), "[Image] Event");
  assert.equal(previewText("voice", null, { mimetype: null, fileName: null, size: null, seconds: 42 }), "[Voice message (0:42)]");
  assert.equal(previewText("document", null, { mimetype: null, fileName: "a.pdf", size: null }), "[a.pdf]");
  assert.equal(previewText("deleted", null, null), "This message was deleted");
  assert.equal(fmtDuration(125), "2:05");
  assert.equal(downloadName("image", { mimetype: "image/jpeg", fileName: null, size: null }, "ID1"), "image-ID1.jpg");
  assert.equal(downloadName("document", { mimetype: null, fileName: "חשבונית/נוב.pdf", size: null }, "x"), "חשבונית_נוב.pdf");
});

test("describeWaContent and protocolAction: real protobuf messages (fields on the prototype)", () => {
  const text = proto.Message.fromObject({ extendedTextMessage: { text: "שלום" } });
  assert.equal(describeWaContent(text)?.text, "שלום");
  assert.equal(describeWaContent(proto.Message.fromObject({ conversation: "hi" }))?.type, "text");
  const img = proto.Message.fromObject({ imageMessage: { caption: "c", jpegThumbnail: Buffer.from([9]) } });
  assert.equal(describeWaContent(img)?.type, "image");
  assert.equal(describeWaContent(img)?.thumb, Buffer.from([9]).toString("base64"));
  assert.equal(describeWaContent(proto.Message.fromObject({ protocolMessage: { type: 0, key: { id: "Z" } } })), null);
  assert.deepEqual(protocolAction(proto.Message.fromObject({ protocolMessage: { type: 0, key: { id: "Z" } } })), { kind: "revoke", id: "Z" });
  assert.equal(protocolAction(text), null);
  const wrapped = proto.Message.fromObject({ ephemeralMessage: { message: { conversation: "e" } } });
  assert.equal(describeWaContent(wrapped)?.text, "e");
});

test("editBlockReason: own text messages for 15 minutes", () => {
  const now = Date.parse("2026-12-04T12:00:00Z");
  const at = (min: number) => new Date(now - min * 60_000);
  assert.equal(editBlockReason({ fromMe: true, type: "text", ts: at(14) }, now), null);
  assert.match(editBlockReason({ fromMe: true, type: "text", ts: at(16) }, now) ?? "", /15 minutes/);
  assert.match(editBlockReason({ fromMe: true, type: "image", ts: at(1) }, now) ?? "", /Only text/);
  assert.match(editBlockReason({ fromMe: true, type: "deleted", ts: at(1) }, now) ?? "", /deleted/);
  assert.match(editBlockReason({ fromMe: false, type: "text", ts: at(1) }, now) ?? "", /your own/);
});

test("deleteBlockReason: only our own messages that are still there", () => {
  assert.equal(deleteBlockReason({ fromMe: true, type: "text" }), null);
  assert.equal(deleteBlockReason({ fromMe: true, type: "image" }), null);
  assert.match(deleteBlockReason({ fromMe: true, type: "deleted" }) ?? "", /already deleted/);
  assert.match(deleteBlockReason({ fromMe: false, type: "text" }) ?? "", /your own/);
});

test("everyoneBlockReason: about 2 days", () => {
  const now = Date.parse("2026-12-05T12:00:00Z");
  const at = (h: number) => new Date(now - h * 3_600_000);
  assert.equal(everyoneBlockReason({ ts: at(1) }, now), null);
  assert.equal(everyoneBlockReason({ ts: at(47.9) }, now), null);
  assert.match(everyoneBlockReason({ ts: at(48.1) }, now) ?? "", /about 2 days/);
  assert.match(everyoneBlockReason({ ts: at(96).toISOString() }, now) ?? "", /only delete it for yourself/);
});

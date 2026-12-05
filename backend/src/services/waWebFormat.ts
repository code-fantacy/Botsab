// Pure helpers for WhatsApp Web: turn a Baileys message's content into what the
// chat view stores and shows. Kept free of I/O so they can be unit tested.

export type WaMsgType =
  | "text" | "image" | "video" | "audio" | "voice" | "document" | "sticker"
  | "location" | "contact" | "poll" | "deleted" | "other";

export type WaStatus = "pending" | "sent" | "delivered" | "read";

export interface WaMedia {
  mimetype: string | null;
  fileName: string | null;
  size: number | null;
  seconds?: number;
  width?: number;
  height?: number;
}

export interface WaContent {
  type: WaMsgType;
  text: string | null;
  media: WaMedia | null;
  /** base64 JPEG preview (images, videos, stickers) */
  thumb: string | null;
  /** The file can be downloaded later, so the raw content is kept */
  downloadable: boolean;
}

export type WaProtocol =
  | { kind: "revoke"; id: string }
  | { kind: "edit"; id: string; content: Record<string, unknown> };

type Obj = Record<string, unknown>;
const obj = (v: unknown): Obj | null => (v && typeof v === "object" ? (v as Obj) : null);
const str = (v: unknown): string | null => (typeof v === "string" && v ? v : null);

function num(v: unknown): number | null {
  if (v === null || v === undefined) return null;
  if (typeof v === "number") return Number.isFinite(v) ? v : null;
  if (typeof v === "object" && typeof (v as { toNumber?: unknown }).toNumber === "function") {
    return (v as { toNumber: () => number }).toNumber();
  }
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

function base64(v: unknown): string | null {
  if (!v) return null;
  if (typeof v === "string") return v;
  if (v instanceof Uint8Array) return v.length ? Buffer.from(v).toString("base64") : null;
  return null;
}

// Wrappers WhatsApp puts around the real content
const WRAPPERS = [
  "ephemeralMessage", "viewOnceMessage", "viewOnceMessageV2", "viewOnceMessageV2Extension",
  "documentWithCaptionMessage", "editedMessage", "deviceSentMessage",
] as const;

/** Removes ephemeral / view-once / device-sent wrappers. */
export function unwrap(content: unknown): Obj | null {
  let c = obj(content);
  for (let i = 0; i < 5 && c; i++) {
    const key = WRAPPERS.find((k) => obj(c![k]));
    if (!key) break;
    c = obj(obj(c[key])!.message);
  }
  return c;
}

// Content that is not a chat message of its own
const SKIP = new Set([
  "reactionMessage", "senderKeyDistributionMessage", "pollUpdateMessage", "messageContextInfo",
  "keepInChatMessage", "pinInChatMessage", "encReactionMessage", "callLogMesssage",
]);

/** Deletes and edits of earlier messages. */
export function protocolAction(content: unknown): WaProtocol | null {
  const c = unwrap(content);
  const p = obj(c?.protocolMessage);
  if (!p) return null;
  const id = str(obj(p.key)?.id);
  if (!id) return null;
  const type = num(p.type);
  // proto.Message.ProtocolMessage.Type: 0 REVOKE, 14 MESSAGE_EDIT
  if (type === 0) return { kind: "revoke", id };
  const edited = obj(p.editedMessage);
  if (type === 14 && edited) return { kind: "edit", id, content: edited };
  return null;
}

function mediaOf(m: Obj, extra: Partial<WaMedia> = {}): WaMedia {
  const media: WaMedia = {
    mimetype: str(m.mimetype),
    fileName: str(m.fileName),
    size: num(m.fileLength),
  };
  const seconds = num(m.seconds);
  const width = num(m.width);
  const height = num(m.height);
  if (seconds) media.seconds = seconds;
  if (width) media.width = width;
  if (height) media.height = height;
  return { ...media, ...extra };
}

/**
 * What a message shows in the chat. null = nothing to show (reactions,
 * protocol messages, key distribution...).
 */
export function describeWaContent(content: unknown): WaContent | null {
  const c = unwrap(content);
  if (!c) return null;
  const keys = Object.keys(c).filter((k) => c[k] !== null && c[k] !== undefined);
  // Not `"protocolMessage" in c`: Baileys messages are protobuf objects whose
  // prototype carries every field (as null), so `in` is always true
  if (keys.length === 0 || keys.every((k) => SKIP.has(k)) || c.protocolMessage) return null;

  const base = { media: null, thumb: null, downloadable: false } as const;
  if (str(c.conversation)) return { ...base, type: "text", text: c.conversation as string };
  const ext = obj(c.extendedTextMessage);
  if (ext && str(ext.text)) return { ...base, type: "text", text: ext.text as string };

  const image = obj(c.imageMessage);
  if (image) return { type: "image", text: str(image.caption), media: mediaOf(image), thumb: base64(image.jpegThumbnail), downloadable: true };
  const video = obj(c.videoMessage) ?? obj(c.ptvMessage);
  if (video) return { type: "video", text: str(video.caption), media: mediaOf(video), thumb: base64(video.jpegThumbnail), downloadable: true };
  const audio = obj(c.audioMessage);
  if (audio) return { type: audio.ptt ? "voice" : "audio", text: null, media: mediaOf(audio), thumb: null, downloadable: true };
  const doc = obj(c.documentMessage);
  if (doc) {
    return {
      type: "document",
      text: str(doc.caption),
      media: mediaOf(doc, { fileName: str(doc.fileName) ?? str(doc.title) }),
      thumb: null,
      downloadable: true,
    };
  }
  const sticker = obj(c.stickerMessage);
  if (sticker) return { type: "sticker", text: null, media: mediaOf(sticker), thumb: null, downloadable: true };

  const loc = obj(c.locationMessage) ?? obj(c.liveLocationMessage);
  if (loc) {
    const lat = num(loc.degreesLatitude);
    const lng = num(loc.degreesLongitude);
    const label = [str(loc.name), str(loc.address)].filter(Boolean).join(", ");
    const coords = lat !== null && lng !== null ? `${lat.toFixed(5)},${lng.toFixed(5)}` : null;
    return { ...base, type: "location", text: [label, coords].filter(Boolean).join(" · ") || null };
  }
  const contact = obj(c.contactMessage);
  if (contact) return { ...base, type: "contact", text: str(contact.displayName) };
  const contacts = obj(c.contactsArrayMessage);
  if (contacts) {
    const list = Array.isArray(contacts.contacts) ? contacts.contacts : [];
    const names = list.map((x) => str(obj(x)?.displayName)).filter(Boolean);
    return { ...base, type: "contact", text: names.join(", ") || str(contacts.displayName) };
  }
  const poll = obj(c.pollCreationMessage) ?? obj(c.pollCreationMessageV2) ?? obj(c.pollCreationMessageV3);
  if (poll) {
    const options = Array.isArray(poll.options) ? poll.options.map((o) => str(obj(o)?.optionName)).filter(Boolean) : [];
    const name = str(poll.name) ?? "";
    return { ...base, type: "poll", text: options.length ? `${name}\n• ${options.join("\n• ")}` : name || null };
  }
  // Buttons, templates, lists and other rich messages: show whatever text they carry
  for (const k of keys) {
    const v = obj(c[k]);
    const text = v && (str(v.text) ?? str(v.contentText) ?? str(v.description) ?? str(v.caption) ?? str(v.title));
    if (text) return { ...base, type: "other", text };
  }
  return { ...base, type: "other", text: null };
}

/** proto.WebMessageInfo.Status: 0 ERROR, 1 PENDING, 2 SERVER_ACK, 3 DELIVERY_ACK, 4 READ, 5 PLAYED */
export function waStatus(status: number | null | undefined): WaStatus | null {
  if (status === null || status === undefined) return null;
  if (status >= 4) return "read";
  if (status === 3) return "delivered";
  if (status === 2) return "sent";
  if (status === 1) return "pending";
  return null;
}

const RANK: Record<WaStatus, number> = { pending: 0, sent: 1, delivered: 2, read: 3 };

/** Status never moves backwards. */
export function advanceWaStatus(current: WaStatus | null, next: WaStatus | null): WaStatus | null {
  if (!next) return current;
  if (!current) return next;
  return RANK[next] > RANK[current] ? next : current;
}

/** Status of our group message from its member receipts: all read = read, all delivered = delivered. */
export function groupStatus(members: number | null, delivered: number, read: number): WaStatus {
  if (members && members > 0) {
    if (read >= members) return "read";
    if (delivered >= members) return "delivered";
  }
  return "sent";
}

/** The one-line preview shown in the chat list. */
export function previewText(type: string, text: string | null, media: WaMedia | null): string {
  const label: Record<string, string> = {
    image: "Image", video: "Video", sticker: "Sticker", location: "Location", contact: "Contact", poll: "Poll",
  };
  const firstLine = text ? text.split("\n")[0] : null;
  switch (type) {
    case "text":
    case "other":
      return firstLine ?? "Message";
    case "deleted":
      return "This message was deleted";
    case "voice":
      return `[Voice message${media?.seconds ? ` (${fmtDuration(media.seconds)})` : ""}]`;
    case "audio":
      return `[Audio${media?.seconds ? ` (${fmtDuration(media.seconds)})` : ""}]`;
    case "document":
      return `[${media?.fileName ?? "File"}]${firstLine ? " " + firstLine : ""}`;
    default:
      return `[${label[type] ?? "Message"}]${firstLine ? " " + firstLine : ""}`;
  }
}

export function fmtDuration(seconds: number): string {
  const s = Math.max(0, Math.round(seconds));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
}

/** File name for a download: the original, else one built from the type and mimetype. */
export function downloadName(type: string, media: WaMedia | null, id: string): string {
  const clean = (s: string) => s.replace(/[^\w.\- ()֐-׿]+/g, "_").slice(0, 150);
  if (media?.fileName) return clean(media.fileName);
  const ext = (media?.mimetype ?? "").split("/")[1]?.split(";")[0]?.replace("jpeg", "jpg").replace("mpeg", "mp3") || "bin";
  return clean(`${type}-${id}.${ext}`);
}

/** WhatsApp accepts edits of a message for 15 minutes after it was sent. */
export const EDIT_WINDOW_MS = 15 * 60 * 1000;

/** Why our message cannot be edited now, or null when it can. */
export function editBlockReason(m: { fromMe: boolean; type: string; ts: Date | string }, now = Date.now()): string | null {
  if (!m.fromMe) return "Only your own messages can be edited.";
  if (m.type === "deleted") return "This message was deleted.";
  if (m.type !== "text") return "Only text messages can be edited here.";
  if (now - new Date(m.ts).getTime() > EDIT_WINDOW_MS) {
    return "WhatsApp allows editing a message only within 15 minutes of sending it. This one was sent more than 15 minutes ago.";
  }
  return null;
}

/** WhatsApp accepts "delete for everyone" for about 2 days; Botsab stays on the safe side of it. */
export const DELETE_FOR_EVERYONE_MS = 48 * 60 * 60 * 1000;

/** Why our message cannot be deleted at all, or null when it can (at least for us). */
export function deleteBlockReason(m: { fromMe: boolean; type: string }): string | null {
  if (!m.fromMe) return "Only your own messages can be deleted.";
  if (m.type === "deleted") return "This message was already deleted for everyone.";
  return null;
}

/** Why our message cannot be deleted for everyone, or null when it can. */
export function everyoneBlockReason(m: { ts: Date | string }, now = Date.now()): string | null {
  if (now - new Date(m.ts).getTime() > DELETE_FOR_EVERYONE_MS) {
    return "WhatsApp allows deleting for everyone for about 2 days after sending. This message is older, so you can only delete it for yourself.";
  }
  return null;
}

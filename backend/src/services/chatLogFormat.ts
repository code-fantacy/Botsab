// Pure helpers for Chat Logs (no database), kept separate so they are easy to test.

export type ChatLogStatus = "failed" | "sent" | "delivered" | "read";

export interface MessageInfo {
  type: string;
  content: string | null;
  mediaName: string | null;
}

const MEDIA_TYPES = ["image", "video", "audio", "document", "sticker"] as const;

// Content keys that change or react to an existing message rather than send a
// new one: these are not logged
const NOT_A_NEW_MESSAGE = ["react", "delete", "edit", "pin", "keep", "disappearingMessagesInChat", "event"];

/** Basename of a URL's path ("https://x/a/b.jpg?x=1" -> "b.jpg"), or null. */
export function mediaNameFromUrl(url: unknown): string | null {
  if (typeof url !== "string" || !url) return null;
  try {
    const p = new URL(url).pathname;
    const name = decodeURIComponent(p.split("/").filter(Boolean).pop() ?? "");
    return name || null;
  } catch {
    return null;
  }
}

function baseName(file: unknown): string | null {
  if (typeof file !== "string" || !file) return null;
  return file.split(/[\\/]/).pop() || null;
}

/**
 * What a Baileys message content object sends: its type, its text or caption
 * and the media file name. Returns null for content that is not a new message
 * (reactions, edits, deletes...).
 */
export function describeContent(content: unknown): MessageInfo | null {
  if (!content || typeof content !== "object") return null;
  const c = content as Record<string, unknown>;
  if (NOT_A_NEW_MESSAGE.some((k) => k in c && c[k] !== undefined)) return null;

  if (typeof c.text === "string") return { type: "text", content: c.text, mediaName: null };

  for (const type of MEDIA_TYPES) {
    const media = c[type];
    if (!media) continue;
    const fileName = typeof c.fileName === "string" ? c.fileName : null;
    const caption = typeof c.caption === "string" && c.caption ? c.caption : null;
    const url = typeof media === "object" && media !== null && "url" in media ? (media as { url: unknown }).url : null;
    const urlName = url instanceof URL ? mediaNameFromUrl(url.toString()) : mediaNameFromUrl(url);
    return { type, content: caption ?? (type === "document" ? fileName : null), mediaName: fileName ?? urlName };
  }

  if (c.poll) return { type: "poll", content: String((c.poll as { name?: unknown }).name ?? "") || null, mediaName: null };
  if (c.location) return { type: "location", content: null, mediaName: null };
  if (c.contacts) return { type: "contact", content: null, mediaName: null };
  return { type: "other", content: null, mediaName: null };
}

/** The same description, from a send request body (used when the send never reached WhatsApp). */
export function describeRequestBody(body: unknown): MessageInfo | null {
  if (!body || typeof body !== "object") return null;
  const b = body as Record<string, unknown>;
  const type = typeof b.type === "string" ? b.type : null;
  if (!type) return null;
  const str = (v: unknown) => (typeof v === "string" && v ? v : null);
  const mediaName = str(b.filename) ?? baseName(b.fileId) ?? mediaNameFromUrl(b.url);
  const content = type === "text" ? str(b.text) : str(b.caption) ?? (type === "document" ? str(b.filename) : null);
  return { type, content, mediaName };
}

/** Media file name from a request body that sent an uploaded file (fileId) or a named document. */
export function mediaNameFromBody(body: unknown): string | null {
  if (!body || typeof body !== "object") return null;
  const b = body as Record<string, unknown>;
  return (typeof b.filename === "string" && b.filename) || baseName(b.fileId) || null;
}

/** Baileys timestamps are seconds as a number or a protobuf Long. */
export function toEpochSeconds(t: unknown): number | null {
  if (t === null || t === undefined) return null;
  if (typeof t === "number") return Number.isFinite(t) && t > 0 ? t : null;
  if (typeof t === "object" && typeof (t as { toNumber?: unknown }).toNumber === "function") {
    const n = (t as { toNumber: () => number }).toNumber();
    return n > 0 ? n : null;
  }
  const n = Number(t);
  return Number.isFinite(n) && n > 0 ? n : null;
}

/**
 * Maps a WhatsApp message status (proto.WebMessageInfo.Status: 0 ERROR,
 * 1 PENDING, 2 SERVER_ACK, 3 DELIVERY_ACK, 4 READ, 5 PLAYED) to a log status.
 */
export function statusFromWa(status: number | null | undefined): ChatLogStatus | null {
  if (status === 3) return "delivered";
  if (status === 4 || status === 5) return "read";
  return null;
}

const RANK: Record<ChatLogStatus, number> = { failed: 0, sent: 1, delivered: 2, read: 3 };

/** A receipt never moves a message backwards (read stays read) and never revives a failed one. */
export function advanceStatus(current: ChatLogStatus, next: ChatLogStatus): ChatLogStatus {
  if (current === "failed") return current;
  return RANK[next] > RANK[current] ? next : current;
}

/** "972524183307@s.whatsapp.net" -> "972524183307"; null for LIDs and groups. */
export function phoneFromJid(jid: string | null | undefined): string | null {
  if (!jid || !jid.endsWith("@s.whatsapp.net")) return null;
  return jid.split("@")[0].split(":")[0] || null;
}

/** Escapes % _ and \ for a LIKE pattern. */
export function escapeLike(s: string): string {
  return s.replace(/[\\%_]/g, (m) => "\\" + m);
}

/** One CSV field: quoted when needed; formulas neutralised so a spreadsheet shows them as text. */
export function csvField(value: unknown): string {
  if (value === null || value === undefined) return "";
  let s = String(value);
  if (/^[=+\-@\t\r]/.test(s)) s = "'" + s;
  return /[",\r\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
}

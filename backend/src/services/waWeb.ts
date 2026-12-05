import { jidNormalizedUser, proto, type GroupMetadata, type WAMessage, type WASocket } from "@whiskeysockets/baileys";
import { db } from "../db/index.js";
import { config } from "../config.js";
import { logger } from "../utils/logger.js";
import { toEpochSeconds } from "./chatLogFormat.js";
import {
  advanceWaStatus,
  describeWaContent,
  groupStatus,
  protocolAction,
  unwrap,
  waStatus,
  type WaStatus,
} from "./waWebFormat.js";

// WhatsApp Web: stores the chats of each paired phone as they happen, for the
// web UI. Listens to the socket only - it never calls readMessages, sendReceipt
// or chatModify, so nothing here sends a read receipt (blue ticks) to anyone.

type GroupMetaFn = (jid: string) => Promise<GroupMetadata | undefined>;

interface Attached {
  socket: WASocket;
  groupMeta: GroupMetaFn;
  /** Events are handled one at a time per instance, so a receipt never overtakes its message */
  queue: Promise<void>;
}

const attached = new Map<string, Attached>();

function enqueue(instanceId: string, what: string, fn: () => Promise<void>): void {
  const a = attached.get(instanceId);
  if (!a) return;
  a.queue = a.queue
    .then(fn)
    .catch((err) => logger.warn({ instanceId, err: err instanceof Error ? err.message : err }, `WhatsApp Web: ${what} failed`));
}

/** Our own account's JIDs (phone number and LID). */
export function selfJids(instanceId: string): Set<string> {
  const user = attached.get(instanceId)?.socket.user;
  return new Set([user?.id, user?.lid].filter((j): j is string => !!j).map(jidNormalizedUser));
}

const isPn = (j: string | null | undefined): j is string => !!j && j.endsWith("@s.whatsapp.net");
const isLid = (j: string | null | undefined): j is string => !!j && j.endsWith("@lid");

type Key = proto.IMessageKey & { remoteJidAlt?: string | null; participantAlt?: string | null };

/** The chat a message belongs to: the phone-number JID when WhatsApp gives one, so a chat is not split in two. */
export function chatJidOf(key: Key): string | null {
  const remote = key.remoteJid;
  if (!remote || remote === "status@broadcast" || remote.endsWith("@broadcast") || remote.endsWith("@newsletter")) return null;
  if (isLid(remote) && isPn(key.remoteJidAlt)) return jidNormalizedUser(key.remoteJidAlt);
  return jidNormalizedUser(remote);
}

function senderOf(key: Key, chatJid: string): string | null {
  if (key.fromMe) return null;
  if (!chatJid.endsWith("@g.us")) return chatJid;
  const p = isLid(key.participant) && isPn(key.participantAlt) ? key.participantAlt : key.participant;
  return p ? jidNormalizedUser(p) : null;
}

/** The message content as JSON for later download, without the preview image (stored apart). */
function rawContent(message: proto.IMessage): Record<string, unknown> {
  const json = proto.Message.toObject(proto.Message.fromObject(message), { bytes: String, longs: Number }) as Record<string, unknown>;
  const inner = unwrap(json);
  for (const k of ["imageMessage", "videoMessage", "ptvMessage", "stickerMessage"]) {
    const m = inner?.[k] as Record<string, unknown> | undefined;
    if (m) delete m.jpegThumbnail;
  }
  return json;
}

const toDate = (t: unknown) => {
  const s = toEpochSeconds(t);
  return s ? new Date(s * 1000) : null;
};

async function groupSize(instanceId: string, jid: string): Promise<number | null> {
  const meta = await attached.get(instanceId)?.groupMeta(jid).catch(() => undefined);
  const n = meta?.participants?.length;
  return n ? n - 1 : null;
}

async function groupName(instanceId: string, jid: string): Promise<string | null> {
  const meta = await attached.get(instanceId)?.groupMeta(jid).catch(() => undefined);
  return meta?.subject ?? null;
}

/** Stores one message. countUnread: a new incoming message (not one replayed on reconnect). */
export function enqueueStore(instanceId: string, msg: WAMessage): Promise<void> {
  if (!attached.has(instanceId)) return storeMessage(instanceId, msg, false);
  return new Promise((resolve) => enqueue(instanceId, "store sent message", () => storeMessage(instanceId, msg, false).finally(resolve)));
}

export async function storeMessage(instanceId: string, msg: WAMessage, countUnread: boolean): Promise<void> {
  const key = msg.key as Key;
  if (!key?.id || !msg.message) return;
  const chatJid = chatJidOf(key);
  if (!chatJid) return;

  const action = protocolAction(msg.message);
  if (action?.kind === "revoke") {
    await db("wa_messages")
      .where({ instance_id: instanceId, wa_id: action.id })
      .update({ msg_type: "deleted", text: null, media: null, thumb: null, raw: null });
    // Our own message deleted for everyone (from the phone, or the echo of a delete from the WhatsApp Web page,
    // which marked it first): Chat Logs keeps the text and shows it as deleted
    if (key.fromMe) {
      await db("chat_logs")
        .where({ instance_id: instanceId, wa_message_id: action.id })
        .whereNull("deleted_at")
        .update({ deleted_at: toDate(msg.messageTimestamp) ?? new Date(), deleted_via: "phone" })
        .catch(() => {});
    }
    return;
  }
  if (action?.kind === "edit") {
    const edited = describeWaContent(action.content);
    if (edited?.text) {
      await db("wa_messages").where({ instance_id: instanceId, wa_id: action.id }).update({ text: edited.text, edited: true });
    }
    return;
  }

  const content = describeWaContent(msg.message);
  if (!content) return;

  const isGroup = chatJid.endsWith("@g.us");
  const fromMe = !!key.fromMe;
  const ts = toDate(msg.messageTimestamp) ?? new Date();
  const status: WaStatus | null = fromMe ? waStatus(msg.status as number | null | undefined) ?? "sent" : null;

  const inserted = await db("wa_messages")
    .insert({
      instance_id: instanceId,
      chat_jid: chatJid,
      wa_id: key.id,
      from_me: fromMe,
      sender_jid: senderOf(key, chatJid),
      sender_name: fromMe ? null : msg.pushName ?? null,
      ts,
      msg_type: content.type,
      text: content.text,
      media: content.media ? JSON.stringify(content.media) : null,
      thumb: content.thumb,
      raw: content.downloadable ? JSON.stringify(rawContent(msg.message)) : null,
      participant: key.participant ?? null,
      status,
      group_size: fromMe && isGroup ? await groupSize(instanceId, chatJid) : null,
    })
    .onConflict(["instance_id", "wa_id", "chat_jid"])
    .ignore()
    .returning("id");
  if (inserted.length === 0) {
    // Seen before (our own send is stored when sent and again when WhatsApp echoes it)
    if (fromMe && status) await applyStatus(instanceId, key.id, status, false);
    return;
  }

  const name = isGroup ? await groupName(instanceId, chatJid) : fromMe ? null : msg.pushName ?? null;
  const addUnread = !fromMe && countUnread ? 1 : 0;
  await db.raw(
    `insert into wa_chats (instance_id, jid, is_group, name, unread_count, last_message_at, updated_at)
     values (?, ?, ?, ?, ?, ?, now())
     on conflict (instance_id, jid) do update set
       name = coalesce(excluded.name, wa_chats.name),
       unread_count = case when ? then 0 else wa_chats.unread_count + excluded.unread_count end,
       last_message_at = greatest(wa_chats.last_message_at, excluded.last_message_at),
       updated_at = now()`,
    [instanceId, chatJid, isGroup, name, addUnread, ts, fromMe]
  );
}

/** Moves our 1:1 message forward (sent, delivered, read). Group messages follow their member receipts. */
async function applyStatus(instanceId: string, waId: string, next: WaStatus, onlyDirect: boolean): Promise<void> {
  const rows = await db("wa_messages")
    .where({ instance_id: instanceId, wa_id: waId, from_me: true })
    .select("id", "status", "chat_jid");
  for (const r of rows) {
    if (onlyDirect && (r.chat_jid as string).endsWith("@g.us") && next !== "sent") continue;
    const status = advanceWaStatus(r.status as WaStatus | null, next);
    if (status === r.status) continue;
    const patch: Record<string, unknown> = { status };
    // When it happened, for Message info (receipts carry no time; they arrive as it happens)
    if (status === "delivered" || status === "read") patch.delivered_at = db.raw("coalesce(delivered_at, now())");
    if (status === "read") patch.read_at = db.raw("coalesce(read_at, now())");
    await db("wa_messages").where({ id: r.id }).update(patch);
  }
}

async function applyReceipt(instanceId: string, waId: string, userJid: string, delivered: Date | null, read: Date | null): Promise<void> {
  const msg = await db("wa_messages")
    .where({ instance_id: instanceId, wa_id: waId, from_me: true })
    .first("id", "chat_jid", "group_size", "status");
  if (!msg || !(msg.chat_jid as string).endsWith("@g.us")) return;
  await db.raw(
    `insert into wa_message_receipts (message_id, participant_jid, delivered_at, read_at) values (?, ?, ?, ?)
     on conflict (message_id, participant_jid) do update set
       delivered_at = coalesce(wa_message_receipts.delivered_at, excluded.delivered_at),
       read_at = coalesce(wa_message_receipts.read_at, excluded.read_at)`,
    [msg.id, userJid, delivered ?? read, read]
  );
  const counts = await db("wa_message_receipts")
    .where({ message_id: msg.id })
    .first(
      db.raw("count(*) filter (where delivered_at is not null)::int as delivered"),
      db.raw("count(*) filter (where read_at is not null)::int as read")
    );
  let members = msg.group_size as number | null;
  if (!members) {
    members = await groupSize(instanceId, msg.chat_jid as string);
    if (members) await db("wa_messages").where({ id: msg.id }).update({ group_size: members });
  }
  const status = advanceWaStatus(msg.status as WaStatus | null, groupStatus(members, Number(counts?.delivered ?? 0), Number(counts?.read ?? 0)));
  if (status !== msg.status) await db("wa_messages").where({ id: msg.id }).update({ status });
}

/** Starts recording the chats of this socket. Called once per socket by the session manager. */
export function attachWaWeb(socket: WASocket, instanceId: string, groupMeta: GroupMetaFn): void {
  attached.set(instanceId, { socket, groupMeta, queue: attached.get(instanceId)?.queue ?? Promise.resolve() });

  socket.ev.on("messages.upsert", ({ messages, type }) => {
    enqueue(instanceId, "store message", async () => {
      for (const msg of messages) await storeMessage(instanceId, msg, type === "notify");
    });
  });

  socket.ev.on("messages.update", (updates) => {
    enqueue(instanceId, "message status", async () => {
      for (const u of updates) {
        const next = waStatus(u.update?.status as number | null | undefined);
        if (u.key?.id && u.key.fromMe && next) await applyStatus(instanceId, u.key.id, next, true);
      }
    });
  });

  socket.ev.on("message-receipt.update", (updates) => {
    enqueue(instanceId, "receipt", async () => {
      const self = selfJids(instanceId);
      for (const u of updates) {
        const user = u.receipt?.userJid ? jidNormalizedUser(u.receipt.userJid) : null;
        if (!u.key?.id || !user || self.has(user)) continue;
        const read = toDate(u.receipt.readTimestamp) ?? toDate(u.receipt.playedTimestamp);
        const delivered = toDate(u.receipt.receiptTimestamp);
        if (!delivered && !read) continue;
        await applyReceipt(instanceId, u.key.id, user, delivered, read);
      }
    });
  });

  // Read on the phone (or another linked device): clear the unread count here too
  socket.ev.on("chats.update", (updates) => {
    enqueue(instanceId, "chat update", async () => {
      for (const c of updates) {
        if (!c.id || c.unreadCount !== 0) continue;
        await db("wa_chats").where({ instance_id: instanceId, jid: jidNormalizedUser(c.id) }).update({ unread_count: 0 });
      }
    });
  });

  socket.ev.on("groups.update", (updates) => {
    enqueue(instanceId, "group name", async () => {
      for (const g of updates) {
        if (g.id && g.subject) await db("wa_chats").where({ instance_id: instanceId, jid: g.id }).update({ name: g.subject });
      }
    });
  });
}

// ── Retention ────────────────────────────────────────────────────────────────

export async function cleanupOldWaMessages(): Promise<void> {
  const deleted = await db("wa_messages")
    .where("ts", "<", db.raw("now() - make_interval(days => ?)", [config.waWebRetentionDays]))
    .delete();
  if (deleted > 0) {
    await db("wa_chats")
      .whereNotExists(db("wa_messages").whereRaw("wa_messages.instance_id = wa_chats.instance_id and wa_messages.chat_jid = wa_chats.jid"))
      .delete();
    logger.info({ deleted, retentionDays: config.waWebRetentionDays }, "Removed old WhatsApp Web messages");
  }
}

export function startWaWebCleanup(): void {
  if (config.waWebRetentionDays <= 0) return;
  const run = () =>
    cleanupOldWaMessages().catch((err) =>
      logger.error({ err: err instanceof Error ? err.message : err }, "WhatsApp Web cleanup failed")
    );
  run();
  setInterval(run, 24 * 60 * 60 * 1000).unref();
}

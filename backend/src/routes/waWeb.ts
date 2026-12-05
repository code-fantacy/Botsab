import { Router, Request, Response } from "express";
import { z } from "zod";
import pino from "pino";
import { downloadMediaMessage, jidNormalizedUser, proto, type WAMessage } from "@whiskeysockets/baileys";
import { requireApiKey } from "../auth/middleware.js";
import { db } from "../db/index.js";
import { sessionManager } from "../sessions/manager.js";
import { escapeLike, phoneFromJid } from "../services/chatLogFormat.js";
import { enqueueStore, selfJids } from "../services/waWeb.js";
import { deleteBlockReason, downloadName, editBlockReason, everyoneBlockReason, previewText, type WaMedia } from "../services/waWebFormat.js";
import { logger } from "../utils/logger.js";

// WhatsApp Web: the chats of a paired phone, for the web UI. Every signed-in
// user sees every instance's chats (an explicit product decision, as in Chat
// Logs). Nothing here sends a read receipt: opening a chat only resets the
// unread count Botsab keeps for itself.
const router = Router();
router.use(requireApiKey);

const instanceParam = z.string().min(1).max(150);
const jidParam = z.string().regex(/^[^@\s]+@(s\.whatsapp\.net|g\.us|lid)$/);

type Row = Record<string, unknown>;
const iso = (d: unknown) => (d ? new Date(d as string).toISOString() : null);

async function instanceOr404(req: Request, res: Response): Promise<string | null> {
  const id = instanceParam.safeParse(req.params.instanceId);
  if (!id.success) {
    res.status(404).json({ error: "Instance not found" });
    return null;
  }
  const row = await db("instances").where({ id: id.data }).first("id");
  if (!row) {
    res.status(404).json({ error: "Instance not found" });
    return null;
  }
  return id.data;
}

function jidOr400(req: Request, res: Response): string | null {
  const jid = jidParam.safeParse(req.params.jid);
  if (!jid.success) {
    res.status(400).json({ error: "Invalid chat" });
    return null;
  }
  return jid.data;
}

/** Contact names saved on the phone, by phone-number JID */
async function contactNames(instanceId: string, jids: string[]): Promise<Map<string, string>> {
  const pns = [...new Set(jids.filter((j) => j.endsWith("@s.whatsapp.net")))];
  if (pns.length === 0) return new Map();
  const rows = await db("whatsapp_contacts").where({ instance_id: instanceId }).whereIn("jid", pns).select("jid", "name", "notify");
  const map = new Map<string, string>();
  for (const r of rows) {
    const n = (r.name as string | null) || (r.notify as string | null);
    if (n) map.set(r.jid as string, n);
  }
  return map;
}

// ── Instances ────────────────────────────────────────────────────────────────

router.get("/instances", async (_req: Request, res: Response) => {
  const rows = await db("instances").select("id", "slug", "phone_number", "status").orderBy("created_at", "asc");
  res.json(rows.map((r) => ({ id: r.id, slug: r.slug, phoneNumber: r.phone_number, status: r.status })));
});

// ── Chats ────────────────────────────────────────────────────────────────────

router.get("/:instanceId/chats", async (req: Request, res: Response) => {
  const instanceId = await instanceOr404(req, res);
  if (!instanceId) return;
  const q = z.object({ q: z.string().max(100).optional() }).parse(req.query);

  const query = db("wa_chats as c")
    .where("c.instance_id", instanceId)
    .joinRaw(
      `left join lateral (
         select m.from_me, m.msg_type, m.text, m.media, m.status, m.sender_name, m.sender_jid, m.ts
         from wa_messages m where m.instance_id = c.instance_id and m.chat_jid = c.jid and m.hidden_at is null
         order by m.ts desc, m.created_at desc limit 1
       ) last on true`
    )
    .leftJoin("whatsapp_contacts as wc", function () {
      this.on("wc.instance_id", "=", "c.instance_id").andOn("wc.jid", "=", "c.jid");
    })
    .select(
      "c.jid", "c.is_group", "c.name", "c.unread_count", "c.last_message_at",
      "wc.name as contact_name", "wc.notify as contact_notify",
      "last.from_me", "last.msg_type", "last.text", "last.media", "last.status", "last.sender_name", "last.sender_jid", "last.ts"
    )
    .orderBy("c.last_message_at", "desc")
    .limit(500);

  const search = q.q?.trim();
  if (search) {
    const p = `%${escapeLike(search)}%`;
    const digits = search.replace(/\D/g, "");
    query.where((w) => {
      w.where("c.name", "ilike", p).orWhere("wc.name", "ilike", p).orWhere("wc.notify", "ilike", p);
      if (digits.length >= 3) w.orWhere("c.jid", "like", `%${digits}%`);
      w.orWhereExists(
        db("wa_messages as s")
          .whereRaw("s.instance_id = c.instance_id and s.chat_jid = c.jid and s.hidden_at is null")
          .where("s.text", "ilike", p)
      );
    });
  }

  const rows = (await query) as Row[];
  const senderNames = await contactNames(instanceId, rows.map((r) => r.sender_jid as string).filter(Boolean));

  res.json(rows.map((r) => {
    const jid = r.jid as string;
    const isGroup = !!r.is_group;
    const name = isGroup
      ? (r.name as string | null)
      : (r.contact_name as string | null) || (r.name as string | null) || (r.contact_notify as string | null);
    const sender = r.sender_jid as string | null;
    const senderName = sender ? senderNames.get(sender) ?? (r.sender_name as string | null) ?? phoneFromJid(sender) : null;
    return {
      jid,
      isGroup,
      name: name || null,
      phone: phoneFromJid(jid),
      unread: Number(r.unread_count ?? 0),
      lastAt: iso(r.ts ?? r.last_message_at),
      last: r.msg_type
        ? {
            fromMe: !!r.from_me,
            type: r.msg_type,
            preview: previewText(r.msg_type as string, r.text as string | null, r.media as WaMedia | null),
            status: r.status ?? null,
            sender: isGroup && !r.from_me ? senderName : null,
          }
        : null,
    };
  }));
});

/** Opening a chat in Botsab: resets Botsab's own unread count. Never tells WhatsApp (no blue ticks). */
router.post("/:instanceId/chats/:jid/seen", async (req: Request, res: Response) => {
  const instanceId = await instanceOr404(req, res);
  if (!instanceId) return;
  const jid = jidOr400(req, res);
  if (!jid) return;
  await db("wa_chats").where({ instance_id: instanceId, jid }).update({ unread_count: 0 });
  res.json({ ok: true });
});

// ── Messages ─────────────────────────────────────────────────────────────────

function messageDto(r: Row, names: Map<string, string>) {
  const sender = r.sender_jid as string | null;
  return {
    id: r.id,
    waId: r.wa_id,
    fromMe: !!r.from_me,
    sender: sender,
    senderName: r.from_me ? null : (sender && names.get(sender)) || (r.sender_name as string | null) || phoneFromJid(sender),
    senderPhone: phoneFromJid(sender),
    ts: iso(r.ts),
    type: r.msg_type,
    text: r.text ?? null,
    media: r.media ?? null,
    thumb: r.thumb ?? null,
    hasFile: !!r.raw,
    status: r.status ?? null,
    edited: !!r.edited,
    isGroup: (r.chat_jid as string).endsWith("@g.us"),
  };
}

const MESSAGE_COLUMNS = [
  "id", "wa_id", "chat_jid", "from_me", "sender_jid", "sender_name", "ts", "msg_type", "text", "media", "thumb",
  db.raw("raw is not null as raw"), "status", "edited",
];

router.get("/:instanceId/chats/:jid/messages", async (req: Request, res: Response) => {
  const instanceId = await instanceOr404(req, res);
  if (!instanceId) return;
  const jid = jidOr400(req, res);
  if (!jid) return;
  const q = z.object({
    before: z.string().datetime().optional(),
    limit: z.coerce.number().int().min(1).max(200).default(60),
  }).parse(req.query);

  const query = db("wa_messages")
    .where({ instance_id: instanceId, chat_jid: jid })
    .whereNull("hidden_at")
    .orderBy([{ column: "ts", order: "desc" }, { column: "created_at", order: "desc" }])
    .limit(q.limit + 1)
    .select(MESSAGE_COLUMNS);
  if (q.before) query.where("ts", "<", q.before);
  const rows = (await query) as Row[];
  const hasMore = rows.length > q.limit;
  const page = rows.slice(0, q.limit).reverse();
  const names = await contactNames(instanceId, page.map((r) => r.sender_jid as string).filter(Boolean));
  res.json({ messages: page.map((r) => messageDto(r, names)), hasMore });
});

/** Sends a text message. No read receipt and no "mark as read" go with it. */
router.post("/:instanceId/chats/:jid/send", async (req: Request, res: Response) => {
  const instanceId = await instanceOr404(req, res);
  if (!instanceId) return;
  const jid = jidOr400(req, res);
  if (!jid) return;
  const { text } = z.object({ text: z.string().trim().min(1).max(65_000) }).parse(req.body);

  const meta = sessionManager.getSession(instanceId);
  if (!meta || meta.status !== "connected") return res.status(409).json({ error: "This WhatsApp number is not connected" });
  try {
    const sent = await meta.socket.sendMessage(jid, { text });
    if (sent) await enqueueStore(instanceId, sent as WAMessage);
    const row = sent?.key?.id
      ? await db("wa_messages").where({ instance_id: instanceId, wa_id: sent.key.id, from_me: true }).first(MESSAGE_COLUMNS)
      : null;
    res.json({ message: row ? messageDto(row as Row, new Map()) : null });
  } catch (err) {
    res.status(502).json({ error: err instanceof Error ? err.message : "Send failed" });
  }
});

// ── Group members and message receipts ───────────────────────────────────────

interface Person {
  jid: string;
  ids: string[];
  name: string | null;
  phone: string | null;
  admin: "admin" | "superadmin" | null;
  isMe: boolean;
}

/** Group members with their best-known names: phone contacts, then WhatsApp's names, then names seen in the chat. */
async function groupMembers(instanceId: string, jid: string): Promise<{ subject: string | null; desc: string | null; members: Person[] } | null> {
  const meta = await sessionManager.getGroupMetadata(instanceId, jid);
  if (!meta) return null;
  const self = selfJids(instanceId);
  const members: Person[] = meta.participants.map((p) => {
    const ids = [p.id, p.lid, p.phoneNumber].filter((j): j is string => !!j).map(jidNormalizedUser);
    const pn = ids.find((j) => j.endsWith("@s.whatsapp.net")) ?? null;
    return {
      jid: pn ?? ids[0],
      ids,
      name: p.name ?? p.notify ?? null,
      phone: phoneFromJid(pn),
      admin: (p.admin as Person["admin"]) ?? null,
      isMe: ids.some((j) => self.has(j)),
    };
  });

  const contacts = await contactNames(instanceId, members.flatMap((m) => m.ids));
  const seen = await db("wa_messages")
    .where({ instance_id: instanceId, chat_jid: jid })
    .whereIn("sender_jid", members.flatMap((m) => m.ids))
    .whereNotNull("sender_name")
    .distinctOn("sender_jid")
    .orderBy([{ column: "sender_jid" }, { column: "ts", order: "desc" }])
    .select("sender_jid", "sender_name");
  const seenNames = new Map(seen.map((s: Row) => [s.sender_jid as string, s.sender_name as string]));
  for (const m of members) {
    const fromContacts = m.ids.map((j) => contacts.get(j)).find(Boolean);
    const fromChat = m.ids.map((j) => seenNames.get(j)).find(Boolean);
    m.name = fromContacts ?? m.name ?? fromChat ?? null;
  }
  return { subject: meta.subject ?? null, desc: meta.desc ?? null, members };
}

router.get("/:instanceId/chats/:jid/info", async (req: Request, res: Response) => {
  const instanceId = await instanceOr404(req, res);
  if (!instanceId) return;
  const jid = jidOr400(req, res);
  if (!jid) return;
  if (!jid.endsWith("@g.us")) return res.status(400).json({ error: "Not a group" });

  const group = await groupMembers(instanceId, jid);
  if (!group) return res.status(503).json({ error: "Group details are available while the number is connected" });
  const rank = (p: Person) => (p.isMe ? 0 : p.admin ? 1 : 2);
  const members = group.members
    .sort((a, b) => rank(a) - rank(b) || (a.name ?? a.phone ?? "~").localeCompare(b.name ?? b.phone ?? "~"))
    .map(({ ids: _ids, ...p }) => p);
  res.json({
    subject: group.subject,
    description: group.desc,
    count: members.length,
    adminCount: members.filter((m) => m.admin).length,
    members,
  });
});

/**
 * Message info for our message: who read it, who has it but has not read it,
 * who has not received it yet. Groups list every current member; a private
 * chat lists the one person.
 */
router.get("/:instanceId/messages/:id/receipts", async (req: Request, res: Response) => {
  const instanceId = await instanceOr404(req, res);
  if (!instanceId) return;
  const id = z.string().uuid().safeParse(req.params.id);
  if (!id.success) return res.status(404).json({ error: "Not found" });
  const msg = await db("wa_messages")
    .where({ id: id.data, instance_id: instanceId })
    .first("id", "chat_jid", "from_me", "status", "delivered_at", "read_at");
  if (!msg || !msg.from_me) return res.status(404).json({ error: "Not found" });

  type Entry = { jid: string; name: string | null; phone: string | null; deliveredAt: string | null; readAt: string | null; delivered: boolean; read: boolean };
  const chatJid = msg.chat_jid as string;

  if (!chatJid.endsWith("@g.us")) {
    const chat = await db("wa_chats").where({ instance_id: instanceId, jid: chatJid }).first("name");
    const contacts = await contactNames(instanceId, [chatJid]);
    const status = msg.status as string | null;
    const read = status === "read";
    const delivered = read || status === "delivered";
    const entry: Entry = {
      jid: chatJid,
      name: contacts.get(chatJid) ?? (chat?.name as string | null) ?? null,
      phone: phoneFromJid(chatJid),
      deliveredAt: delivered ? iso(msg.delivered_at ?? msg.read_at) : null,
      readAt: read ? iso(msg.read_at) : null,
      delivered,
      read,
    };
    return res.json({ membersKnown: true, recipients: [entry] });
  }

  const receipts = await db("wa_message_receipts").where({ message_id: msg.id }).select("participant_jid", "delivered_at", "read_at");
  const group = await groupMembers(instanceId, chatJid);
  const entries: Entry[] = [];
  const byId = new Map<string, Entry>();
  for (const m of group?.members ?? []) {
    if (m.isMe) continue;
    const e: Entry = { jid: m.jid, name: m.name, phone: m.phone, deliveredAt: null, readAt: null, delivered: false, read: false };
    entries.push(e);
    m.ids.forEach((j) => byId.set(j, e));
  }
  const self = selfJids(instanceId);
  for (const r of receipts) {
    const j = jidNormalizedUser(r.participant_jid as string);
    if (self.has(j)) continue;
    let e = byId.get(j);
    if (!e) {
      // Someone who has left the group since
      e = { jid: j, name: null, phone: phoneFromJid(j), deliveredAt: null, readAt: null, delivered: false, read: false };
      entries.push(e);
      byId.set(j, e);
    }
    e.deliveredAt = iso(r.delivered_at ?? r.read_at);
    e.readAt = iso(r.read_at);
    e.read = !!r.read_at;
    e.delivered = !!(r.delivered_at ?? r.read_at);
  }
  const missing = await contactNames(instanceId, entries.filter((e) => !e.name).map((e) => e.jid));
  for (const e of entries) if (!e.name) e.name = missing.get(e.jid) ?? null;
  res.json({ membersKnown: !!group, recipients: entries });
});

/** Edits our text message on WhatsApp (both sides see the new text and "edited"). */
router.post("/:instanceId/messages/:id/edit", async (req: Request, res: Response) => {
  const instanceId = await instanceOr404(req, res);
  if (!instanceId) return;
  const id = z.string().uuid().safeParse(req.params.id);
  if (!id.success) return res.status(404).json({ error: "Not found" });
  const { text } = z.object({ text: z.string().trim().min(1).max(65_000) }).parse(req.body);

  const msg = await db("wa_messages").where({ id: id.data, instance_id: instanceId }).first("id", "wa_id", "chat_jid", "from_me", "msg_type", "ts", "text");
  if (!msg) return res.status(404).json({ error: "Not found" });
  const reason = editBlockReason({ fromMe: !!msg.from_me, type: msg.msg_type as string, ts: msg.ts as Date });
  if (reason) return res.status(409).json({ error: reason });
  if (text === msg.text) return res.json({ ok: true });

  const meta = sessionManager.getSession(instanceId);
  if (!meta || meta.status !== "connected") return res.status(409).json({ error: "This WhatsApp number is not connected" });
  try {
    const key = { remoteJid: msg.chat_jid as string, id: msg.wa_id as string, fromMe: true };
    await meta.socket.sendMessage(msg.chat_jid as string, { text, edit: key });
  } catch (err) {
    return res.status(502).json({ error: err instanceof Error ? err.message : "Edit failed" });
  }
  await db("wa_messages").where({ id: msg.id }).update({ text, edited: true });
  // Chat Logs shows the message as it now reads
  await db("chat_logs").where({ instance_id: instanceId, wa_message_id: msg.wa_id }).update({ content: text }).catch(() => {});
  res.json({ ok: true });
});

/**
 * Deletes our message.
 * everyone: WhatsApp replaces it with "This message was deleted" on both sides. Chat Logs keeps the text, marked deleted.
 * me: gone from Botsab and, through WhatsApp's sync, from the phone; the other side still has it. Chat Logs is unchanged.
 */
router.post("/:instanceId/messages/:id/delete", async (req: Request, res: Response) => {
  const instanceId = await instanceOr404(req, res);
  if (!instanceId) return;
  const id = z.string().uuid().safeParse(req.params.id);
  if (!id.success) return res.status(404).json({ error: "Not found" });
  const { scope } = z.object({ scope: z.enum(["everyone", "me"]) }).parse(req.body);

  const msg = await db("wa_messages")
    .where({ id: id.data, instance_id: instanceId })
    .whereNull("hidden_at")
    .first("id", "wa_id", "chat_jid", "from_me", "msg_type", "ts");
  if (!msg) return res.status(404).json({ error: "Not found" });
  const reason =
    deleteBlockReason({ fromMe: !!msg.from_me, type: msg.msg_type as string }) ??
    (scope === "everyone" ? everyoneBlockReason({ ts: msg.ts as Date }) : null);
  if (reason) return res.status(409).json({ error: reason });

  const meta = sessionManager.getSession(instanceId);
  if (!meta || meta.status !== "connected") return res.status(409).json({ error: "This WhatsApp number is not connected" });
  const chatJid = msg.chat_jid as string;
  const waId = msg.wa_id as string;
  const key = { remoteJid: chatJid, id: waId, fromMe: true };

  if (scope === "everyone") {
    // Mark Chat Logs before sending: WhatsApp echoes the deletion back, and the echo alone would read as "from the phone"
    const logs = db("chat_logs").where({ instance_id: instanceId, wa_message_id: waId });
    const marked = await logs.clone().whereNull("deleted_at").update({ deleted_at: db.fn.now(), deleted_via: "wa-web" }).catch(() => 0);
    try {
      await meta.socket.sendMessage(chatJid, { delete: key });
    } catch (err) {
      if (marked) await logs.clone().where({ deleted_via: "wa-web" }).update({ deleted_at: null, deleted_via: null }).catch(() => {});
      return res.status(502).json({ error: err instanceof Error ? err.message : "Delete failed" });
    }
    await db("wa_messages").where({ id: msg.id }).update({ msg_type: "deleted", text: null, media: null, thumb: null, raw: null });
    return res.json({ ok: true });
  }

  // For me: WhatsApp's app-state sync removes it from the phone too. If that sync fails it is still hidden here.
  let phoneSynced = true;
  try {
    const timestamp = Math.floor(new Date(msg.ts as Date).getTime() / 1000);
    await meta.socket.chatModify({ deleteForMe: { deleteMedia: false, key, timestamp } }, chatJid);
  } catch (err) {
    phoneSynced = false;
    logger.warn({ err, instanceId, waId }, "Delete for me: WhatsApp sync failed; hidden in Botsab only");
  }
  await db("wa_messages").where({ id: msg.id }).update({ hidden_at: db.fn.now() });
  res.json({ ok: true, phoneSynced });
});

// ── Media ────────────────────────────────────────────────────────────────────

const MAX_MEDIA_BYTES = 100 * 1024 * 1024;

/** The file of a received (or sent) media message, fetched from WhatsApp on demand. */
router.get("/:instanceId/messages/:id/media", async (req: Request, res: Response) => {
  const instanceId = await instanceOr404(req, res);
  if (!instanceId) return;
  const id = z.string().uuid().safeParse(req.params.id);
  if (!id.success) return res.status(404).json({ error: "Not found" });
  const row = await db("wa_messages")
    .where({ id: id.data, instance_id: instanceId })
    .first("id", "wa_id", "chat_jid", "from_me", "participant", "msg_type", "media", "raw");
  if (!row?.raw) return res.status(404).json({ error: "This message has no file" });
  const media = row.media as WaMedia | null;
  if (media?.size && media.size > MAX_MEDIA_BYTES) return res.status(413).json({ error: "File is larger than 100 MB" });

  const session = sessionManager.getSession(instanceId);
  const message = proto.Message.fromObject(row.raw as Record<string, unknown>);
  const waMsg = {
    key: { remoteJid: row.chat_jid, id: row.wa_id, fromMe: row.from_me, ...(row.participant ? { participant: row.participant } : {}) },
    message,
  } as WAMessage;
  try {
    const buffer = await downloadMediaMessage(waMsg, "buffer", {}, {
      logger: pino({ level: "silent" }),
      // Old files are gone from WhatsApp's servers; the phone is asked to upload them again
      reuploadRequest: async (m) => {
        if (!session || session.status !== "connected") throw new Error("the number is not connected, so the phone cannot re-upload it");
        const updated = await session.socket.updateMediaMessage(m);
        if (updated.message) {
          const json = proto.Message.toObject(proto.Message.fromObject(updated.message), { bytes: String, longs: Number });
          await db("wa_messages").where({ id: row.id }).update({ raw: JSON.stringify(json) }).catch(() => {});
        }
        return updated;
      },
    });
    const name = downloadName(row.msg_type as string, media, row.wa_id as string);
    const ascii = name.replace(/[^\x20-\x7e]/g, "_").replace(/"/g, "");
    res.setHeader("Content-Type", media?.mimetype?.split(";")[0] || "application/octet-stream");
    res.setHeader(
      "Content-Disposition",
      `${req.query.download ? "attachment" : "inline"}; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(name)}`
    );
    res.setHeader("Cache-Control", "private, max-age=3600");
    res.send(buffer);
  } catch (err) {
    res.status(502).json({
      error: `Could not get the file from WhatsApp: ${err instanceof Error ? err.message : "unknown error"}`,
    });
  }
});

export default router;

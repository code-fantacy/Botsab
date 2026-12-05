import { Router, Request, Response } from "express";
import { z } from "zod";
import type { Knex } from "knex";
import { jidNormalizedUser } from "@whiskeysockets/baileys";
import { requireApiKey } from "../auth/middleware.js";
import { db } from "../db/index.js";
import { config } from "../config.js";
import { sessionManager } from "../sessions/manager.js";
import { csvField, escapeLike, phoneFromJid } from "../services/chatLogFormat.js";

// Chat Logs: every message sent through Botsab. Every signed-in user sees all
// messages of all instances (an explicit product decision).
const router = Router();
router.use(requireApiKey);

const ZONES = new Set<string>([...Intl.supportedValuesOf("timeZone"), "UTC"]);
function zoneOf(tz: string | undefined): string {
  if (tz && ZONES.has(tz)) return tz;
  return ZONES.has(config.timezone) ? config.timezone : "UTC";
}

const date = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const time = z.string().regex(/^\d{2}:\d{2}$/);
const SORTS = ["date", "time", "to", "type", "source", "content", "sent", "receipt"] as const;

const filterSchema = z.object({
  tz: z.string().max(64).optional(),
  dateFrom: date.optional(),
  dateTo: date.optional(),
  timeFrom: time.optional(),
  timeTo: time.optional(),
  to: z.string().max(100).optional(),
  content: z.string().max(200).optional(),
  type: z.string().max(20).optional(),
  source: z.enum(["api", "ui", "campaign", "mcp", "other"]).optional(),
  sent: z.enum(["ok", "failed"]).optional(),
  receipt: z.enum(["read", "delivered", "pending", "none"]).optional(),
  sort: z.enum(SORTS).default("date"),
  dir: z.enum(["asc", "desc"]).default("desc"),
});
const listSchema = filterSchema.extend({
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(10).max(200).default(50),
});
type Filters = z.infer<typeof filterSchema>;

const RECEIPT_STATUS = { read: "read", delivered: "delivered", pending: "sent", none: "failed" } as const;
const LOCAL = "(chat_logs.sent_at at time zone ?)";

/** Column filters; withStatus = false leaves out Sent and Received/Read (the stat tiles count across those). */
function applyFilters(q: Knex.QueryBuilder, f: Filters, tz: string, withStatus: boolean): void {
  if (f.dateFrom) q.whereRaw(`${LOCAL}::date >= ?::date`, [tz, f.dateFrom]);
  if (f.dateTo) q.whereRaw(`${LOCAL}::date <= ?::date`, [tz, f.dateTo]);
  if (f.timeFrom) q.whereRaw(`to_char(${LOCAL}, 'HH24:MI') >= ?`, [tz, f.timeFrom]);
  if (f.timeTo) q.whereRaw(`to_char(${LOCAL}, 'HH24:MI') <= ?`, [tz, f.timeTo]);
  const to = f.to?.trim();
  if (to) {
    const digits = to.replace(/\D/g, "");
    q.where((w) => {
      w.where("chat_logs.to_name", "ilike", `%${escapeLike(to)}%`);
      if (digits.length >= 3) w.orWhere("chat_logs.to_jid", "like", `%${digits}%`);
    });
  }
  const content = f.content?.trim();
  if (content) {
    const p = `%${escapeLike(content)}%`;
    q.where((w) => w.where("chat_logs.content", "ilike", p).orWhere("chat_logs.media_name", "ilike", p));
  }
  if (f.type) q.where("chat_logs.msg_type", f.type);
  if (f.source) q.where("chat_logs.source", f.source);
  if (!withStatus) return;
  if (f.sent === "ok") q.whereNot("chat_logs.status", "failed");
  if (f.sent === "failed") q.where("chat_logs.status", "failed");
  if (f.receipt) q.where("chat_logs.status", RECEIPT_STATUS[f.receipt]);
}

function applySort(q: Knex.QueryBuilder, f: Filters, tz: string): void {
  const dir = f.dir === "asc" ? "asc" : "desc";
  const exprs: Record<(typeof SORTS)[number], string> = {
    date: `chat_logs.sent_at ${dir}`,
    time: `(${LOCAL})::time ${dir}`,
    to: `lower(coalesce(chat_logs.to_name, chat_logs.to_jid)) ${dir}`,
    type: `chat_logs.msg_type ${dir}`,
    source: `chat_logs.source ${dir}`,
    content: `lower(coalesce(chat_logs.content, chat_logs.media_name, '')) ${dir}`,
    sent: `(case when chat_logs.status = 'failed' then 0 else 1 end) ${dir}`,
    receipt: `(case chat_logs.status when 'read' then 3 when 'delivered' then 2 when 'sent' then 1 else 0 end) ${dir}, chat_logs.read_count ${dir}`,
  };
  q.orderByRaw(`${exprs[f.sort]}, chat_logs.sent_at desc`, f.sort === "time" ? [tz] : []);
}

function baseQuery() {
  return db("chat_logs")
    .leftJoin("api_keys", "api_keys.id", "chat_logs.api_key_id")
    .select("chat_logs.*", "api_keys.label as key_label");
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type LogRow = Record<string, any>;

function toDto(r: LogRow, preview: boolean) {
  const content = (r.content as string | null) ?? null;
  return {
    id: r.id,
    sentAt: r.sent_at,
    instanceId: r.instance_id,
    source: r.source,
    sourceDetail: r.source === "api" && r.key_label ? `key: ${r.key_label}` : r.source_detail,
    toJid: r.to_jid,
    toName: r.to_name,
    toPhone: phoneFromJid(r.to_jid),
    isGroup: r.is_group,
    groupSize: r.group_size,
    type: r.msg_type,
    content: preview && content && content.length > 300 ? content.slice(0, 300) + "…" : content,
    mediaName: r.media_name,
    status: r.status,
    error: r.error,
    deliveredAt: r.delivered_at,
    readAt: r.read_at,
    deliveredCount: r.delivered_count,
    readCount: r.read_count,
    waMessageId: r.wa_message_id,
    deletedAt: r.deleted_at ?? null,
    deletedVia: r.deleted_via ?? null,
  };
}

router.get("/", async (req: Request, res: Response) => {
  const f = listSchema.parse(req.query);
  const tz = zoneOf(f.tz);

  const rowsQ = baseQuery();
  applyFilters(rowsQ, f, tz, true);
  applySort(rowsQ, f, tz);
  rowsQ.limit(f.pageSize).offset((f.page - 1) * f.pageSize);

  const totalQ = db("chat_logs");
  applyFilters(totalQ, f, tz, true);

  const statsQ = db("chat_logs");
  applyFilters(statsQ, f, tz, false);

  const [rows, total, stats] = await Promise.all([
    rowsQ,
    totalQ.count({ count: "*" }).first(),
    statsQ
      .first(
        db.raw(`count(*)::int as "all"`),
        db.raw(`count(*) filter (where status <> 'failed')::int as "sent"`),
        db.raw(`count(*) filter (where status = 'failed')::int as "failed"`),
        db.raw(`count(*) filter (where status = 'read')::int as "read"`)
      ),
  ]);

  res.json({
    items: (rows as LogRow[]).map((r) => toDto(r, true)),
    total: Number(total?.count ?? 0),
    page: f.page,
    pageSize: f.pageSize,
    stats: {
      all: Number(stats?.all ?? 0),
      sent: Number(stats?.sent ?? 0),
      failed: Number(stats?.failed ?? 0),
      read: Number(stats?.read ?? 0),
    },
  });
});

const TYPE_LABEL: Record<string, string> = { text: "Text", image: "Image", video: "Video", document: "Document", audio: "Audio" };
const SOURCE_LABEL: Record<string, string> = { api: "API", ui: "Web UI", campaign: "Campaign", mcp: "MCP", other: "Other" };
const STATUS_LABEL: Record<string, string> = { failed: "Failed", sent: "Sent", delivered: "Delivered", read: "Read" };

router.get("/export.csv", async (req: Request, res: Response) => {
  const f = filterSchema.parse(req.query);
  const tz = zoneOf(f.tz);
  const q = baseQuery();
  applyFilters(q, f, tz, true);
  applySort(q, f, tz);
  const rows = (await q.limit(50_000)) as LogRow[];

  const fmt = new Intl.DateTimeFormat("sv-SE", {
    timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false,
  });
  const stamp = (d: unknown) => (d ? fmt.format(new Date(d as string)) : "");

  const header = ["Date", "Time", "To", "Number / group ID", "Type", "Source", "Source detail", "Message", "Media",
    "Sent", "Error", "Status", "Delivered at", "Read at", "Read by", "Group size", "Deleted for everyone at"];
  const lines = [header.map(csvField).join(",")];
  for (const r of rows) {
    const [d, t] = stamp(r.sent_at).split(" ");
    const dto = toDto(r, false);
    lines.push([
      d, t, dto.toName ?? "", dto.toPhone ?? dto.toJid, TYPE_LABEL[dto.type] ?? dto.type,
      SOURCE_LABEL[dto.source] ?? dto.source, dto.sourceDetail ?? "", dto.content ?? "", dto.mediaName ?? "",
      dto.status === "failed" ? "No" : "Yes", dto.error ?? "", STATUS_LABEL[dto.status] ?? dto.status,
      stamp(dto.deliveredAt), stamp(dto.readAt), dto.isGroup ? dto.readCount : "", dto.groupSize ?? "", stamp(dto.deletedAt),
    ].map(csvField).join(","));
  }

  const today = stamp(new Date()).split(" ")[0];
  res.setHeader("Content-Type", "text/csv; charset=utf-8");
  res.setHeader("Content-Disposition", `attachment; filename="chat-logs-${today}.csv"`);
  // BOM so Excel opens Hebrew text as UTF-8
  res.send("﻿" + lines.join("\r\n"));
});

interface Recipient {
  jid: string;
  name: string | null;
  phone: string | null;
  deliveredAt: Date | null;
  readAt: Date | null;
}

/** One message with who it was delivered to and read by. Groups list every current member. */
router.get("/:id", async (req: Request, res: Response) => {
  const id = z.string().uuid().safeParse(req.params.id);
  if (!id.success) return res.status(404).json({ error: "Not found" });

  const row = (await baseQuery().where("chat_logs.id", id.data).first()) as LogRow | undefined;
  if (!row) return res.status(404).json({ error: "Not found" });
  const log = toDto(row, false);

  if (!row.is_group) {
    const recipients: Recipient[] = row.status === "failed" ? [] : [{
      jid: row.to_jid, name: row.to_name, phone: phoneFromJid(row.to_jid), deliveredAt: row.delivered_at, readAt: row.read_at,
    }];
    return res.json({ log, recipients, membersKnown: true });
  }

  const receipts = await db("chat_log_receipts").where({ log_id: row.id }).select("participant_jid", "delivered_at", "read_at");
  const meta = await sessionManager.getGroupMetadata(row.instance_id, row.to_jid);
  const self = sessionManager.getSession(row.instance_id)?.socket.user;
  const selfIds = new Set([self?.id, self?.lid].filter((j): j is string => !!j).map(jidNormalizedUser));

  const recipients: Recipient[] = [];
  const byJid = new Map<string, Recipient>();
  for (const p of meta?.participants ?? []) {
    const ids = [p.id, p.lid, p.phoneNumber].filter((j): j is string => !!j).map(jidNormalizedUser);
    if (ids.some((j) => selfIds.has(j))) continue;
    const pn = ids.find((j) => j.endsWith("@s.whatsapp.net")) ?? null;
    const rec: Recipient = { jid: pn ?? ids[0], name: p.name ?? p.notify ?? null, phone: phoneFromJid(pn), deliveredAt: null, readAt: null };
    recipients.push(rec);
    ids.forEach((j) => byJid.set(j, rec));
  }
  for (const r of receipts) {
    const jid = jidNormalizedUser(r.participant_jid);
    if (selfIds.has(jid)) continue;
    let rec = byJid.get(jid);
    if (!rec) {
      // Someone who has since left the group
      rec = { jid, name: null, phone: phoneFromJid(jid), deliveredAt: null, readAt: null };
      recipients.push(rec);
      byJid.set(jid, rec);
    }
    rec.deliveredAt = r.delivered_at;
    rec.readAt = r.read_at;
  }

  // Names from the phone's contacts where WhatsApp gave none
  const missing = recipients.filter((r) => !r.name && r.phone).map((r) => `${r.phone}@s.whatsapp.net`);
  if (missing.length) {
    const contacts = await db("whatsapp_contacts")
      .where({ instance_id: row.instance_id })
      .whereIn("jid", missing)
      .select("jid", "name", "notify");
    const names = new Map(contacts.map((c: { jid: string; name: string | null; notify: string | null }) => [c.jid, c.name || c.notify]));
    for (const r of recipients) if (!r.name && r.phone) r.name = names.get(`${r.phone}@s.whatsapp.net`) ?? null;
  }

  res.json({ log, recipients, membersKnown: !!meta });
});

export default router;

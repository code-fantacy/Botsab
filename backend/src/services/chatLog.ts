import { AsyncLocalStorage } from "async_hooks";
import type { Request, Response, NextFunction } from "express";
import { jidNormalizedUser, type GroupMetadata, type MessageUserReceiptUpdate, type WAMessageUpdate, type WASocket } from "@whiskeysockets/baileys";
import { db } from "../db/index.js";
import { config } from "../config.js";
import { logger } from "../utils/logger.js";
import {
  advanceStatus,
  describeContent,
  describeRequestBody,
  mediaNameFromBody,
  statusFromWa,
  toEpochSeconds,
  type ChatLogStatus,
  type MessageInfo,
} from "./chatLogFormat.js";

// ── Where a send came from ───────────────────────────────────────────────────
// A request (or a campaign run) carries a context through every await, so the
// socket wrapper below knows who sent a message without each send site passing it.

export type ChatLogSource = "api" | "ui" | "campaign" | "mcp" | "other";

export interface ChatLogContext {
  source: ChatLogSource;
  detail?: string | null;
  userId?: string | null;
  mediaName?: string | null;
  req?: Request;
  /** Set once a message of this request was logged, so the failure hook does not log it again */
  logged?: boolean;
  /** The error a send route answered with */
  responseError?: string;
}

const store = new AsyncLocalStorage<ChatLogContext>();

export function runWithChatLogContext<T>(ctx: ChatLogContext, fn: () => T): T {
  return store.run(ctx, fn);
}

const UI_PAGES: Record<string, string> = {
  instances: "Instances page",
  groups: "Groups page",
  campaigns: "Campaigns page",
  dashboard: "Dashboard",
  docs: "API Docs page",
  "whatsapp-web": "WhatsApp Web page",
};

// POST /instances/:instanceId/messages/send and /instances/:instanceId/groups/:groupId/send
const SINGLE_SEND_ROUTE = /^\/instances\/([^/]+)\/(?:messages\/send|groups\/([^/]+)\/send)\/?$/;

/**
 * Express middleware: opens a context for the request. The web UI marks its
 * requests with "x-botsab-source: ui:<page path>"; anything else is the API
 * (or MCP). For the two single-send routes it also logs a send that failed
 * before reaching WhatsApp (instance not connected, file not found...).
 */
export function chatLogMiddleware(req: Request, res: Response, next: NextFunction) {
  const header = String(req.headers["x-botsab-source"] ?? "");
  const ctx: ChatLogContext = { source: "api", req };
  if (req.path.startsWith("/mcp")) {
    ctx.source = "mcp";
    ctx.detail = "MCP client";
  } else if (header.startsWith("ui")) {
    ctx.source = "ui";
    const page = (header.split(":")[1] ?? "").replace(/^\/+/, "").split("/")[0].toLowerCase();
    ctx.detail = UI_PAGES[page] ?? "Web UI";
  }

  const match = req.method === "POST" ? SINGLE_SEND_ROUTE.exec(req.path) : null;
  if (match) {
    const json = res.json.bind(res);
    res.json = ((body?: unknown) => {
      const err = body && typeof body === "object" ? (body as { error?: unknown }).error : undefined;
      if (typeof err === "string") ctx.responseError = err;
      return json(body);
    }) as typeof res.json;
    res.on("finish", () => {
      // 400 = the send failed; validation errors are bad requests, not sends
      if (ctx.logged || res.statusCode !== 400 || !ctx.responseError || ctx.responseError === "Validation error") return;
      const instanceId = decodeURIComponent(match[1]);
      const groupId = match[2] ? decodeURIComponent(match[2]) : null;
      const body = req.body as Record<string, unknown> | undefined;
      const to = groupId ? (groupId.endsWith("@g.us") ? groupId : `${groupId}@g.us`) : typeof body?.to === "string" ? body.to : null;
      const info = describeRequestBody(body);
      if (!to || !info) return;
      void recordFailure(instanceId, to, info, ctx.responseError, ctx);
    });
  }

  store.run(ctx, () => next());
}

// ── Writing log rows ─────────────────────────────────────────────────────────

type GroupMetaFn = (jid: string) => Promise<GroupMetadata | undefined>;
const groupMetaResolvers = new Map<string, GroupMetaFn>();
const sockets = new Map<string, WASocket>();

/** Our own account's JIDs (phone and LID), so our other devices' receipts are not counted. */
function selfJids(instanceId: string): Set<string> {
  const user = sockets.get(instanceId)?.user;
  return new Set([user?.id, user?.lid].filter((j): j is string => !!j).map(jidNormalizedUser));
}

// Inserts still in flight, so a receipt that arrives first waits for its row
const pendingInserts = new Map<string, Promise<void>>();

async function contactName(instanceId: string, jid: string): Promise<string | null> {
  const row = await db("whatsapp_contacts").where({ instance_id: instanceId, jid }).first("name", "notify");
  return (row?.name as string | undefined) || (row?.notify as string | undefined) || null;
}

async function recipientInfo(instanceId: string, jid: string): Promise<{ name: string | null; groupSize: number | null }> {
  try {
    if (jid.endsWith("@g.us")) {
      const meta = await groupMetaResolvers.get(instanceId)?.(jid);
      // Members other than us: the people who can receive and read it
      const size = meta?.participants?.length;
      return { name: meta?.subject ?? null, groupSize: size ? size - 1 : null };
    }
    return { name: await contactName(instanceId, jid), groupSize: null };
  } catch {
    return { name: null, groupSize: null };
  }
}

function sourceFields(ctx: ChatLogContext | undefined) {
  const req = ctx?.req;
  return {
    source: ctx?.source ?? "other",
    source_detail: ctx?.detail ?? null,
    user_id: ctx?.userId ?? req?.userId ?? null,
    api_key_id: ctx?.source === "api" || ctx?.source === "ui" ? req?.keyId ?? null : null,
  };
}

async function insertLog(row: Record<string, unknown>): Promise<void> {
  try {
    await db("chat_logs").insert(row);
  } catch (err) {
    logger.warn({ err: err instanceof Error ? err.message : err }, "Chat log insert failed");
  }
}

async function recordSent(instanceId: string, jid: string, info: MessageInfo, waMessageId: string | null, ctx: ChatLogContext | undefined) {
  const { name, groupSize } = await recipientInfo(instanceId, jid);
  await insertLog({
    instance_id: instanceId,
    ...sourceFields(ctx),
    to_jid: jid,
    to_name: name,
    is_group: jid.endsWith("@g.us"),
    group_size: groupSize,
    msg_type: info.type,
    content: info.content,
    media_name: info.mediaName ?? ctx?.mediaName ?? mediaNameFromBody(ctx?.req?.body),
    wa_message_id: waMessageId,
    status: "sent",
  });
}

/** Logs a message that could not be sent. */
export async function recordFailure(
  instanceId: string,
  to: string,
  info: MessageInfo | null,
  error: string,
  ctx: ChatLogContext | undefined = store.getStore()
): Promise<void> {
  if (!info) return;
  if (ctx) ctx.logged = true;
  const jid = to.includes("@") ? to : `${to.replace(/\D/g, "")}@s.whatsapp.net`;
  const { name, groupSize } = await recipientInfo(instanceId, jid);
  await insertLog({
    instance_id: instanceId,
    ...sourceFields(ctx),
    to_jid: jid,
    to_name: name,
    is_group: jid.endsWith("@g.us"),
    group_size: groupSize,
    msg_type: info.type,
    content: info.content,
    media_name: info.mediaName ?? ctx?.mediaName ?? mediaNameFromBody(ctx?.req?.body),
    status: "failed",
    error: error.slice(0, 1000),
  });
}

/** Same as recordFailure, from a Baileys content object. */
export function recordContentFailure(instanceId: string, to: string, content: unknown, error: string): Promise<void> {
  return recordFailure(instanceId, to, describeContent(content), error);
}

/**
 * Wraps socket.sendMessage so every message Botsab sends is logged, whichever
 * route, campaign or tool sent it. Failures are logged by the callers, which
 * know when a send is final (some retry on "No sessions").
 */
export function instrumentSocket(socket: WASocket, instanceId: string, groupMeta: GroupMetaFn): void {
  groupMetaResolvers.set(instanceId, groupMeta);
  sockets.set(instanceId, socket);
  const original = socket.sendMessage.bind(socket);
  const wrapped: typeof socket.sendMessage = async (jid, content, options) => {
    const result = await original(jid, content, options);
    const info = describeContent(content);
    if (info && jid !== "status@broadcast") {
      const ctx = store.getStore();
      if (ctx) ctx.logged = true;
      const waId = result?.key?.id ?? null;
      const p = recordSent(instanceId, jid, info, waId, ctx);
      if (waId) {
        const key = `${instanceId}:${waId}`;
        pendingInserts.set(key, p);
        p.finally(() => pendingInserts.delete(key));
      }
    }
    return result;
  };
  socket.sendMessage = wrapped;
}

// ── Receipts ─────────────────────────────────────────────────────────────────

async function findLog(instanceId: string, waId: string) {
  await pendingInserts.get(`${instanceId}:${waId}`);
  return db("chat_logs")
    .where({ instance_id: instanceId, wa_message_id: waId })
    .first("id", "status", "is_group");
}

const toDate = (t: unknown) => {
  const s = toEpochSeconds(t);
  return s ? new Date(s * 1000) : null;
};

/** 1:1 messages: delivery and read status arrive as messages.update. */
export async function handleMessageUpdates(instanceId: string, updates: WAMessageUpdate[]): Promise<void> {
  for (const u of updates) {
    const waId = u.key?.id;
    const next = statusFromWa(u.update?.status ?? null);
    if (!waId || !next) continue;
    const row = await findLog(instanceId, waId);
    if (!row || row.is_group) continue;
    const status = advanceStatus(row.status as ChatLogStatus, next);
    const at = toDate(u.update?.messageTimestamp) ?? new Date();
    const patch: Record<string, unknown> = { status, delivered_at: db.raw("coalesce(delivered_at, ?)", [at]) };
    if (next === "read") patch.read_at = db.raw("coalesce(read_at, ?)", [at]);
    await db("chat_logs").where({ id: row.id }).update(patch);
  }
}

/** Group messages: one receipt per member arrives as message-receipt.update. */
export async function handleReceiptUpdates(instanceId: string, updates: MessageUserReceiptUpdate[]): Promise<void> {
  const touched = new Set<string>();
  const self = selfJids(instanceId);
  for (const u of updates) {
    const waId = u.key?.id;
    const user = u.receipt?.userJid ? jidNormalizedUser(u.receipt.userJid) : null;
    if (!waId || !user || self.has(user)) continue;
    const row = await findLog(instanceId, waId);
    if (!row) continue;
    const read = toDate(u.receipt.readTimestamp) ?? toDate(u.receipt.playedTimestamp);
    const delivered = toDate(u.receipt.receiptTimestamp) ?? read;
    if (!delivered && !read) continue;
    await db.raw(
      `insert into chat_log_receipts (log_id, participant_jid, delivered_at, read_at) values (?, ?, ?, ?)
       on conflict (log_id, participant_jid) do update set
         delivered_at = coalesce(chat_log_receipts.delivered_at, excluded.delivered_at),
         read_at = coalesce(chat_log_receipts.read_at, excluded.read_at)`,
      [row.id, user, delivered, read]
    );
    touched.add(row.id as string);
  }

  for (const id of touched) {
    const counts = await db("chat_log_receipts")
      .where({ log_id: id })
      .first(
        db.raw("count(*) filter (where delivered_at is not null)::int as delivered"),
        db.raw("count(*) filter (where read_at is not null)::int as read"),
        db.raw("min(delivered_at) as first_delivered"),
        db.raw("min(read_at) as first_read")
      );
    const delivered = Number(counts?.delivered ?? 0);
    const read = Number(counts?.read ?? 0);
    await db("chat_logs")
      .where({ id })
      .whereNot({ status: "failed" })
      .update({
        delivered_count: delivered,
        read_count: read,
        status: read > 0 ? "read" : delivered > 0 ? "delivered" : "sent",
        delivered_at: counts?.first_delivered ?? null,
        read_at: counts?.first_read ?? null,
      });
  }
}

// ── Retention ────────────────────────────────────────────────────────────────

const CLEANUP_INTERVAL_MS = 24 * 60 * 60 * 1000;

export async function cleanupOldChatLogs(): Promise<void> {
  const deleted = await db("chat_logs")
    .where("sent_at", "<", db.raw("now() - make_interval(days => ?)", [config.chatLogRetentionDays]))
    .delete();
  if (deleted > 0) logger.info({ deleted, retentionDays: config.chatLogRetentionDays }, "Removed old chat logs");
}

export function startChatLogCleanup(): void {
  if (config.chatLogRetentionDays <= 0) {
    logger.info("Chat log cleanup disabled (CHAT_LOG_RETENTION_DAYS <= 0)");
    return;
  }
  const run = () =>
    cleanupOldChatLogs().catch((err) =>
      logger.error({ err: err instanceof Error ? err.message : err }, "Chat log cleanup failed")
    );
  run();
  setInterval(run, CLEANUP_INTERVAL_MS).unref();
}

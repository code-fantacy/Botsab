// Phone offline alerts: watches whether each instance's phone is online and,
// when it is not, sends the alerts set on the Instances page from the instance
// itself (a linked device keeps sending while the phone is off).
import crypto from "crypto";
import { proto, jidNormalizedUser, type BinaryNode, type WASocket } from "@whiskeysockets/baileys";
import { db } from "../db/index.js";
import { config } from "../config.js";
import { logger } from "../utils/logger.js";
import { runWithChatLogContext } from "./chatLog.js";
import {
  backText, dueAlerts, isOffline, isOwnPhone, MIN, needsProbe, offlineSince, offlineText, reminderText,
  splitJid, testText, type AlertSettings, type WatchState,
} from "./phoneWatchLogic.js";

interface Live {
  socket: WASocket;
  instanceId: string;
  connectedAt: Date | null;
  selfUsers: Set<string>;
  probePending: boolean;
  lastSeenWrite: number;
  busy: boolean;
}

const live = new Map<string, Live>();
const TABLE = "phone_watch";

type Row = Record<string, unknown>;
const d = (v: unknown) => (v ? new Date(v as string) : null);

function stateOf(row: Row): WatchState {
  return {
    watchStartedAt: d(row.watch_started_at) ?? new Date(),
    lastSeenAt: d(row.last_seen_at),
    probeSentAt: d(row.probe_sent_at),
    offlineAlertAt: d(row.offline_alert_at),
    reminderDate: (row.reminder_date as string | null) ?? null,
  };
}

export function settingsOf(row: Row | undefined): AlertSettings {
  return {
    enabled: !!row?.alert_enabled,
    phones: String(row?.alert_phones ?? "").split(",").filter(Boolean),
    offlineEnabled: row ? !!row.offline_enabled : true,
    offlineHours: Number(row?.offline_hours ?? 3),
    dailyEnabled: row ? !!row.daily_enabled : true,
    dailyTime: String(row?.daily_time ?? "10:00"),
    backEnabled: row ? !!row.back_enabled : true,
  };
}

async function getRow(instanceId: string): Promise<Row> {
  const row = await db(TABLE).where({ instance_id: instanceId }).first();
  if (row) return row;
  await db(TABLE).insert({ instance_id: instanceId }).onConflict("instance_id").ignore();
  return db(TABLE).where({ instance_id: instanceId }).first();
}

function selfUsersOf(socket: WASocket): Set<string> {
  const users = [socket.user?.id, socket.user?.lid].map((j) => splitJid(j)?.user).filter((u): u is string => !!u);
  return new Set(users);
}

/** Starts watching an instance's phone. Called for every new socket. */
export function attachPhoneWatch(socket: WASocket, instanceId: string): void {
  const entry: Live = { socket, instanceId, connectedAt: null, selfUsers: new Set(), probePending: false, lastSeenWrite: 0, busy: false };
  live.set(instanceId, entry);

  socket.ev.on("connection.update", ({ connection }) => {
    if (connection === "open") {
      entry.connectedAt = new Date();
      entry.selfUsers = selfUsersOf(socket);
      getRow(instanceId).catch((err) => logger.warn({ instanceId, err: err?.message }, "Phone watch: row init failed"));
    } else if (connection === "close") {
      entry.connectedAt = null;
    }
  });

  // Any receipt or message from our own phone (device 0) means it is online:
  // the answer to our ping, a message typed on the phone, a chat read on it...
  const onNode = (node: BinaryNode) => {
    const from = node.attrs?.participant || node.attrs?.from;
    if (entry.selfUsers.size && isOwnPhone(from, entry.selfUsers)) {
      phoneSeen(entry).catch((err) => logger.warn({ instanceId, err: err?.message }, "Phone watch: seen update failed"));
    }
  };
  socket.ws.on("CB:receipt", onNode);
  socket.ws.on("CB:message", onNode);
}

async function phoneSeen(entry: Live): Promise<void> {
  const now = Date.now();
  // Most activity needs no write: last_seen is kept to the minute
  if (!entry.probePending && now - entry.lastSeenWrite < MIN) return;
  entry.lastSeenWrite = now;
  entry.probePending = false;
  const row = await getRow(entry.instanceId);
  const s = stateOf(row);
  const hadAlerts = !!(s.offlineAlertAt || row.reminder_at);
  await db(TABLE).where({ instance_id: entry.instanceId }).update({
    last_seen_at: new Date(now), probe_sent_at: null,
    offline_alert_at: null, reminder_date: null, reminder_at: null, reminder_day: null, updated_at: new Date(),
  });
  if (!hadAlerts) return;
  logger.info({ instanceId: entry.instanceId }, "Phone watch: phone back online");
  const cfg = settingsOf(row);
  if (cfg.enabled && cfg.backEnabled && cfg.phones.length) {
    const inst = await instanceInfo(entry.instanceId);
    await sendAlert(entry, cfg.phones, backText(inst.slug, now - offlineSince(s).getTime()), "back");
  }
}

async function instanceInfo(instanceId: string): Promise<{ slug: string; phone: string | null }> {
  const inst = await db("instances").where({ id: instanceId }).first("slug", "phone_number");
  return { slug: inst?.slug ?? instanceId, phone: inst?.phone_number ?? null };
}

/** Sends one alert to each number, logged in Chat Logs as "Phone offline alert". */
async function sendAlert(entry: Live, phones: string[], text: string, kind: string): Promise<{ sent: string[]; failed: { phone: string; error: string }[] }> {
  const sent: string[] = [];
  const failed: { phone: string; error: string }[] = [];
  for (const phone of phones) {
    try {
      await runWithChatLogContext({ source: "other", detail: "Phone offline alert" }, () =>
        entry.socket.sendMessage(`${phone}@s.whatsapp.net`, { text })
      );
      sent.push(phone);
    } catch (err) {
      failed.push({ phone, error: err instanceof Error ? err.message : String(err) });
    }
  }
  if (sent.length) {
    await db(TABLE).where({ instance_id: entry.instanceId }).update({
      last_alert_at: new Date(), last_alert_kind: kind, last_alert_to: sent.join(","), updated_at: new Date(),
    });
  }
  logger.info({ instanceId: entry.instanceId, kind, sent: sent.length, failed: failed.length }, "Phone watch: alert sent");
  return { sent, failed };
}

/** Pings our own phone: it confirms with a receipt only when it is online. */
async function sendProbe(entry: Live): Promise<void> {
  const me = entry.socket.user?.id;
  if (!me) return;
  await entry.socket.sendPeerDataOperationMessage({
    peerDataOperationRequestType: proto.Message.PeerDataOperationRequestType.PLACEHOLDER_MESSAGE_RESEND,
    // A message id the phone does not have: it answers with nothing to resend
    placeholderMessageResendRequest: [{ messageKey: { remoteJid: jidNormalizedUser(me), fromMe: true, id: "3EB0" + crypto.randomBytes(8).toString("hex").toUpperCase() } }],
  });
  entry.probePending = true;
  await db(TABLE).where({ instance_id: entry.instanceId }).update({ probe_sent_at: new Date(), updated_at: new Date() });
}

async function tick(entry: Live): Promise<void> {
  const connectedAt = entry.connectedAt;
  if (!connectedAt || entry.busy) return;
  entry.busy = true;
  try {
    const now = new Date();
    const row = await getRow(entry.instanceId);
    const s = stateOf(row);
    if (needsProbe(s, connectedAt, now)) {
      await sendProbe(entry);
      return;
    }
    const due = dueAlerts(settingsOf(row), s, connectedAt, now, config.timezone);
    if (!due.length) return;
    const cfg = settingsOf(row);
    const inst = await instanceInfo(entry.instanceId);
    for (const a of due) {
      if (a.kind === "offline") {
        await db(TABLE).where({ instance_id: entry.instanceId }).update({ offline_alert_at: now });
        await sendAlert(entry, cfg.phones, offlineText(inst.slug, inst.phone, now.getTime() - offlineSince(s).getTime()), "offline");
      } else {
        await db(TABLE).where({ instance_id: entry.instanceId }).update({
          reminder_date: a.date, reminder_at: now, reminder_day: a.day,
          // The reminder already said the phone is offline
          offline_alert_at: s.offlineAlertAt ?? now,
        });
        await sendAlert(entry, cfg.phones, reminderText(inst.slug, inst.phone, a.day), "reminder");
      }
    }
  } finally {
    entry.busy = false;
  }
}

let timer: NodeJS.Timeout | null = null;

export function startPhoneWatch(): void {
  if (timer) return;
  const run = () => {
    for (const entry of live.values()) {
      tick(entry).catch((err) => logger.warn({ instanceId: entry.instanceId, err: err?.message }, "Phone watch: check failed"));
    }
  };
  timer = setInterval(run, MIN);
  timer.unref();
}

export interface PhoneWatchInfo {
  lastSeenAt: string | null;
  offlineSince: string | null;
  offline: boolean;
  checking: boolean;
  lastAlert: { at: string; kind: string; to: string[] } | null;
  settings: AlertSettings;
  timezone: string;
}

/** What the Instances page shows for one instance. */
export function watchInfo(instanceId: string, row: Row | undefined): PhoneWatchInfo {
  const settings = settingsOf(row);
  const connectedAt = live.get(instanceId)?.connectedAt ?? null;
  const s = row ? stateOf(row) : null;
  const now = new Date();
  const offline = !!(s && connectedAt && isOffline(s, connectedAt, now));
  return {
    lastSeenAt: s?.lastSeenAt?.toISOString() ?? null,
    offlineSince: offline && s ? offlineSince(s).toISOString() : null,
    offline,
    checking: !!(s && connectedAt && !offline && !s.lastSeenAt),
    lastAlert: row?.last_alert_at
      ? { at: new Date(row.last_alert_at as string).toISOString(), kind: String(row.last_alert_kind), to: String(row.last_alert_to ?? "").split(",").filter(Boolean) }
      : null,
    settings,
    timezone: config.timezone,
  };
}

export async function watchInfoFor(instanceIds: string[]): Promise<Map<string, PhoneWatchInfo>> {
  const rows = instanceIds.length ? await db(TABLE).whereIn("instance_id", instanceIds) : [];
  const byId = new Map(rows.map((r: Row) => [String(r.instance_id), r]));
  return new Map(instanceIds.map((id) => [id, watchInfo(id, byId.get(id))]));
}

export async function saveSettings(instanceId: string, s: AlertSettings): Promise<void> {
  await getRow(instanceId);
  await db(TABLE).where({ instance_id: instanceId }).update({
    alert_enabled: s.enabled, alert_phones: s.phones.join(","), offline_enabled: s.offlineEnabled,
    offline_hours: s.offlineHours, daily_enabled: s.dailyEnabled, daily_time: s.dailyTime, back_enabled: s.backEnabled,
    updated_at: new Date(),
  });
}

/** Sends the test alert now. null when the instance is not connected. */
export async function sendTestAlert(instanceId: string, phones: string[]) {
  const entry = live.get(instanceId);
  if (!entry?.connectedAt) return null;
  const inst = await instanceInfo(instanceId);
  return sendAlert(entry, phones, testText(inst.slug), "test");
}

export async function deleteWatch(instanceId: string): Promise<void> {
  await db(TABLE).where({ instance_id: instanceId }).delete();
}

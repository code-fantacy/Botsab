// Pure rules for phone offline alerts, kept free of I/O so they can be unit tested.
//
// A linked device (Botsab) keeps working while the phone is off, but WhatsApp
// logs out every linked device once the phone has been offline for 14 days.
// WhatsApp does not tell a linked device that the phone is offline, so Botsab
// pings it: a "peer" message to our own phone, which the phone confirms with a
// receipt only when it is online. Anything else the phone sends (a message
// typed on it, a chat read on it) counts as seen too.

export const MIN = 60_000;
export const HOUR = 60 * MIN;
export const DAY = 24 * HOUR;

/** Ping the phone when nothing was heard from it for this long. */
export const PROBE_EVERY_MS = 55 * MIN;
/** An unanswered ping this old = the phone is offline. */
export const PROBE_TIMEOUT_MS = 3 * MIN;
/** While offline, ping again this often (in case one was lost). */
export const PROBE_RETRY_MS = 6 * HOUR;
export const REMINDER_FROM_DAY = 10;
export const CUTOFF_DAYS = 14;
export const OFFLINE_HOURS = [1, 3, 6, 12, 24] as const;

export interface WatchState {
  watchStartedAt: Date;
  lastSeenAt: Date | null;
  probeSentAt: Date | null;
  offlineAlertAt: Date | null;
  reminderDate: string | null;
}

export interface AlertSettings {
  enabled: boolean;
  phones: string[];
  offlineEnabled: boolean;
  offlineHours: number;
  dailyEnabled: boolean;
  dailyTime: string; // HH:MM
  backEnabled: boolean;
}

/**
 * A phone number as WhatsApp wants it: digits with the country code.
 * "+972 50-123-4567", "00972501234567" and (with country code 972) "050-1234567"
 * all give "972501234567". null when it cannot be a phone number.
 */
export function normalizePhone(raw: string, countryCode: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed || /[^\d\s+\-().]/.test(trimmed)) return null;
  let digits = trimmed.replace(/\D/g, "");
  if (digits.startsWith("00")) digits = digits.slice(2);
  else if (digits.startsWith("0") && !trimmed.startsWith("+")) digits = countryCode + digits.slice(1);
  return digits.length >= 8 && digits.length <= 15 && !digits.startsWith("0") ? digits : null;
}

/** Comma (or semicolon / new line) separated numbers: the valid ones, normalized and unique, and the rest. */
export function parsePhones(raw: string, countryCode: string): { phones: string[]; invalid: string[] } {
  const phones: string[] = [];
  const invalid: string[] = [];
  for (const part of raw.split(/[,;\n]/)) {
    if (!part.trim()) continue;
    const p = normalizePhone(part, countryCode);
    if (!p) invalid.push(part.trim());
    else if (!phones.includes(p)) phones.push(p);
  }
  return { phones, invalid };
}

/** "972544791036:12@s.whatsapp.net" -> { user: "972544791036", device: 12 } */
export function splitJid(jid: string | null | undefined): { user: string; device: number; server: string } | null {
  if (!jid) return null;
  const at = jid.indexOf("@");
  if (at < 0) return null;
  const [userAgent, device] = jid.slice(0, at).split(":");
  const user = userAgent.split("_")[0];
  return user ? { user, device: device ? Number(device) || 0 : 0, server: jid.slice(at + 1) } : null;
}

/** The stanza came from our own phone: our user (number or LID) on device 0. */
export function isOwnPhone(jid: string | null | undefined, selfUsers: Set<string>): boolean {
  const j = splitJid(jid);
  return !!j && (j.server === "s.whatsapp.net" || j.server === "lid") && j.device === 0 && selfUsers.has(j.user);
}

/** Pings only count from the current connection: one sent before a reconnect may never be answered. */
function livePing(s: WatchState, connectedAt: Date): Date | null {
  return s.probeSentAt && s.probeSentAt >= connectedAt ? s.probeSentAt : null;
}

export function needsProbe(s: WatchState, connectedAt: Date, now: Date): boolean {
  const ping = livePing(s, connectedAt);
  if (ping) return now.getTime() - ping.getTime() >= PROBE_RETRY_MS;
  return !s.lastSeenAt || now.getTime() - s.lastSeenAt.getTime() >= PROBE_EVERY_MS;
}

export function isOffline(s: WatchState, connectedAt: Date, now: Date): boolean {
  const ping = livePing(s, connectedAt);
  return !!ping && now.getTime() - ping.getTime() >= PROBE_TIMEOUT_MS;
}

/** When the phone was last known online (the start of watching when never seen). */
export function offlineSince(s: WatchState): Date {
  return s.lastSeenAt ?? s.watchStartedAt;
}

/** Local date and minutes after midnight in a time zone. */
export function localParts(now: Date, timeZone: string): { date: string; minutes: number } {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat("en-CA", {
      timeZone, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23",
    }).formatToParts(now).map((p) => [p.type, p.value])
  );
  return { date: `${parts.year}-${parts.month}-${parts.day}`, minutes: Number(parts.hour) * 60 + Number(parts.minute) };
}

export function parseTime(hhmm: string): number | null {
  const m = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(hhmm);
  return m ? Number(m[1]) * 60 + Number(m[2]) : null;
}

export type DueAlert = { kind: "offline" } | { kind: "reminder"; day: number; date: string };

/**
 * What to send now. The offline alert goes once per offline period. The daily
 * reminder goes once a local day at the set time, counted at that time, so the
 * day number moves on by one each day (day 10 first).
 */
export function dueAlerts(cfg: AlertSettings, s: WatchState, connectedAt: Date, now: Date, timeZone: string): DueAlert[] {
  if (!cfg.enabled || cfg.phones.length === 0 || !isOffline(s, connectedAt, now)) return [];
  const since = offlineSince(s).getTime();
  const out: DueAlert[] = [];
  if (cfg.dailyEnabled) {
    const local = localParts(now, timeZone);
    const at = parseTime(cfg.dailyTime);
    if (at !== null && local.minutes >= at && s.reminderDate !== local.date) {
      const scheduled = now.getTime() - (local.minutes - at) * MIN;
      const day = Math.floor((scheduled - since) / DAY);
      if (day >= REMINDER_FROM_DAY) out.push({ kind: "reminder", day, date: local.date });
    }
  }
  // The reminder already says the phone is offline
  if (cfg.offlineEnabled && !s.offlineAlertAt && out.length === 0 && now.getTime() - since >= cfg.offlineHours * HOUR) {
    out.push({ kind: "offline" });
  }
  return out;
}

/** "45 minutes", "3 hours", "2 days 4 hours", "11 days" */
export function fmtSpan(ms: number): string {
  const plural = (n: number, w: string) => `${n} ${w}${n === 1 ? "" : "s"}`;
  const mins = Math.max(1, Math.floor(ms / MIN));
  if (mins < 60) return plural(mins, "minute");
  const hours = Math.floor(mins / 60);
  if (hours < 24) return plural(hours, "hour");
  const days = Math.floor(hours / 24);
  const rest = hours % 24;
  return days >= 3 || rest === 0 ? plural(days, "day") : `${plural(days, "day")} ${plural(rest, "hour")}`;
}

const plus = (phone: string | null) => (phone ? `+${phone}` : "the instance's number");

export function offlineText(slug: string, phone: string | null, offlineMs: number): string {
  return [
    `⚠️ *Botsab: the phone of ${slug} is offline*`,
    `WhatsApp on ${plus(phone)} hasn't been online for ${fmtSpan(offlineMs)}.`,
    `Botsab still sends, but after ${CUTOFF_DAYS} days offline WhatsApp disconnects it and SocioBird posts will fail.`,
    "Turn the phone on and open WhatsApp.",
  ].join("\n");
}

export function reminderText(slug: string, phone: string | null, day: number): string {
  const left = CUTOFF_DAYS - day;
  return [
    `⏰ *Botsab: day ${day} of ${CUTOFF_DAYS}*`,
    `The phone of ${slug} (${plus(phone)}) hasn't been online for ${day} days.`,
    left > 0
      ? `In about ${left} day${left === 1 ? "" : "s"} WhatsApp will disconnect Botsab and SocioBird posts will fail.`
      : `The ${CUTOFF_DAYS} days are up: WhatsApp can disconnect Botsab at any moment, and SocioBird posts will then fail.`,
    "Open WhatsApp on the phone today.",
  ].join("\n");
}

export function backText(slug: string, offlineMs: number): string {
  return [`✅ *Botsab: the phone of ${slug} is back online*`, `It was offline for ${fmtSpan(offlineMs)}.`].join("\n");
}

export function testText(slug: string): string {
  return [`🔔 *Botsab: test alert*`, `Phone offline alerts for ${slug} will be sent to this number.`].join("\n");
}

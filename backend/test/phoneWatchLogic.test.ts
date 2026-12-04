import { test } from "node:test";
import assert from "node:assert/strict";
import {
  backText, DAY, dueAlerts, fmtSpan, HOUR, isOffline, isOwnPhone, localParts, MIN, needsProbe, normalizePhone,
  offlineText, parsePhones, parseTime, reminderText, splitJid, type AlertSettings, type WatchState,
} from "../src/services/phoneWatchLogic.js";

const TZ = "Asia/Jerusalem";

test("normalizePhone: international, local and junk", () => {
  assert.equal(normalizePhone("972501234567", "972"), "972501234567");
  assert.equal(normalizePhone("+972 50-123-4567", "972"), "972501234567");
  assert.equal(normalizePhone("050-1234567", "972"), "972501234567");
  assert.equal(normalizePhone("00972501234567", "972"), "972501234567");
  assert.equal(normalizePhone("+1 (415) 555-0100", "972"), "14155550100");
  assert.equal(normalizePhone("abc", "972"), null);
  assert.equal(normalizePhone("123", "972"), null);
  assert.equal(normalizePhone("", "972"), null);
});

test("parsePhones: splits, dedupes and reports bad entries", () => {
  assert.deepEqual(parsePhones("972501234567, 050-1234567; +972 52 000 0000", "972"), {
    phones: ["972501234567", "972520000000"], invalid: [],
  });
  assert.deepEqual(parsePhones("972501234567, hello", "972").invalid, ["hello"]);
  assert.deepEqual(parsePhones(" , ", "972"), { phones: [], invalid: [] });
});

test("isOwnPhone: only device 0 of our own number or LID", () => {
  const self = new Set(["972544791036", "123456789012345"]);
  assert.deepEqual(splitJid("972544791036:12@s.whatsapp.net"), { user: "972544791036", device: 12, server: "s.whatsapp.net" });
  assert.equal(isOwnPhone("972544791036@s.whatsapp.net", self), true);
  assert.equal(isOwnPhone("972544791036:0@s.whatsapp.net", self), true);
  assert.equal(isOwnPhone("123456789012345@lid", self), true);
  assert.equal(isOwnPhone("972544791036:12@s.whatsapp.net", self), false); // Botsab itself
  assert.equal(isOwnPhone("972501111111@s.whatsapp.net", self), false);
  assert.equal(isOwnPhone("120363000000000000@g.us", self), false);
  assert.equal(isOwnPhone(undefined, self), false);
});

const t0 = new Date("2026-12-01T08:00:00Z");
const at = (ms: number) => new Date(t0.getTime() + ms);
const base: WatchState = { watchStartedAt: t0, lastSeenAt: t0, probeSentAt: null, offlineAlertAt: null, reminderDate: null };
const cfg: AlertSettings = {
  enabled: true, phones: ["972501234567"], offlineEnabled: true, offlineHours: 3,
  dailyEnabled: true, dailyTime: "10:00", backEnabled: true,
};

test("pings: when quiet, once per connection, retried while unanswered", () => {
  const connected = t0;
  assert.equal(needsProbe(base, connected, at(30 * MIN)), false);
  assert.equal(needsProbe(base, connected, at(56 * MIN)), true);
  const pinged = { ...base, probeSentAt: at(56 * MIN) };
  assert.equal(needsProbe(pinged, connected, at(2 * HOUR)), false);
  assert.equal(needsProbe(pinged, connected, at(7 * HOUR)), true);
  // A ping from before a reconnect does not count
  assert.equal(needsProbe(pinged, at(3 * HOUR), at(3 * HOUR)), true);
  assert.equal(isOffline(pinged, at(3 * HOUR), at(4 * HOUR)), false);
  assert.equal(needsProbe({ ...base, lastSeenAt: null }, connected, at(MIN)), true);
});

test("offline: only after an unanswered ping", () => {
  const pinged = { ...base, probeSentAt: at(HOUR) };
  assert.equal(isOffline(pinged, t0, at(HOUR + 2 * MIN)), false);
  assert.equal(isOffline(pinged, t0, at(HOUR + 3 * MIN)), true);
  assert.equal(isOffline(base, t0, at(5 * HOUR)), false);
});

test("dueAlerts: offline alert once, after the set hours", () => {
  const off = { ...base, probeSentAt: at(HOUR) };
  assert.deepEqual(dueAlerts(cfg, off, t0, at(2 * HOUR), TZ), []);
  assert.deepEqual(dueAlerts(cfg, off, t0, at(3 * HOUR), TZ), [{ kind: "offline" }]);
  assert.deepEqual(dueAlerts(cfg, { ...off, offlineAlertAt: at(3 * HOUR) }, t0, at(4 * HOUR), TZ), []);
  assert.deepEqual(dueAlerts({ ...cfg, enabled: false }, off, t0, at(4 * HOUR), TZ), []);
  assert.deepEqual(dueAlerts({ ...cfg, phones: [] }, off, t0, at(4 * HOUR), TZ), []);
  assert.deepEqual(dueAlerts({ ...cfg, offlineEnabled: false }, off, t0, at(4 * HOUR), TZ), []);
});

test("dueAlerts: daily reminder from day 10 at the set local time, day number moves by one", () => {
  // Last seen 1 Dec 10:00 Jerusalem (08:00Z); the phone stays off
  const off = { ...base, probeSentAt: at(HOUR), offlineAlertAt: at(3 * HOUR) };
  // 10 Dec 10:00 local: only 9 days at the reminder time
  assert.deepEqual(dueAlerts(cfg, off, t0, at(9 * DAY), TZ), []);
  // 11 Dec 09:59 local: before the time
  assert.deepEqual(dueAlerts(cfg, off, t0, at(10 * DAY - MIN), TZ), []);
  // 11 Dec 10:00 local: day 10
  assert.deepEqual(dueAlerts(cfg, off, t0, at(10 * DAY), TZ), [{ kind: "reminder", day: 10, date: "2026-12-11" }]);
  // Later that day, already sent
  assert.deepEqual(dueAlerts(cfg, { ...off, reminderDate: "2026-12-11" }, t0, at(10 * DAY + 5 * HOUR), TZ), []);
  // Next day: day 11
  assert.deepEqual(dueAlerts(cfg, { ...off, reminderDate: "2026-12-11" }, t0, at(11 * DAY + 2 * MIN), TZ),
    [{ kind: "reminder", day: 11, date: "2026-12-12" }]);
  // Missed the time (restart): sent later the same day, same day number
  assert.deepEqual(dueAlerts(cfg, { ...off, reminderDate: "2026-12-11" }, t0, at(11 * DAY + 6 * HOUR), TZ),
    [{ kind: "reminder", day: 11, date: "2026-12-12" }]);
  // Reminders off
  assert.deepEqual(dueAlerts({ ...cfg, dailyEnabled: false }, off, t0, at(10 * DAY), TZ), []);
});

test("dueAlerts: the day 10 count starts at the reminder time, not the moment of day 10", () => {
  // Last seen at 15:00 local: day 10 starts at 15:00, first reminder the next morning
  const seen = new Date("2026-12-01T13:00:00Z");
  const s = { ...base, lastSeenAt: seen, probeSentAt: new Date(seen.getTime() + HOUR), offlineAlertAt: seen };
  assert.deepEqual(dueAlerts(cfg, s, seen, new Date("2026-12-11T13:30:00Z"), TZ), []);
  assert.deepEqual(dueAlerts(cfg, s, seen, new Date("2026-12-12T08:00:00Z"), TZ), [{ kind: "reminder", day: 10, date: "2026-12-12" }]);
});

test("dueAlerts: reminder replaces a late offline alert", () => {
  const off = { ...base, probeSentAt: at(HOUR) };
  assert.deepEqual(dueAlerts(cfg, off, t0, at(10 * DAY), TZ), [{ kind: "reminder", day: 10, date: "2026-12-11" }]);
});

test("time helpers", () => {
  assert.deepEqual(localParts(new Date("2026-12-04T08:05:00Z"), TZ), { date: "2026-12-04", minutes: 10 * 60 + 5 });
  assert.equal(parseTime("10:00"), 600);
  assert.equal(parseTime("23:59"), 1439);
  assert.equal(parseTime("24:00"), null);
  assert.equal(parseTime("9:00"), null);
  assert.equal(fmtSpan(45 * MIN), "45 minutes");
  assert.equal(fmtSpan(HOUR), "1 hour");
  assert.equal(fmtSpan(3 * HOUR + 20 * MIN), "3 hours");
  assert.equal(fmtSpan(2 * DAY + 4 * HOUR), "2 days 4 hours");
  assert.equal(fmtSpan(11 * DAY + 4 * HOUR), "11 days");
});

test("message texts", () => {
  assert.match(offlineText("main", "972520000000", 3 * HOUR), /phone of main is offline\*\nWhatsApp on \+972520000000 hasn't been online for 3 hours/);
  assert.match(reminderText("main", "972520000000", 11), /day 11 of 14\*[\s\S]*11 days[\s\S]*In about 3 days/);
  assert.match(reminderText("main", null, 13), /In about 1 day WhatsApp/);
  assert.match(reminderText("main", null, 15), /14 days are up/);
  assert.match(backText("main", 2 * DAY + 4 * HOUR), /back online\*\nIt was offline for 2 days 4 hours/);
});

import { useState } from "react";
import { Bell, Smartphone } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogDescription } from "@/components/ui/dialog";
import { savePhoneAlert, testPhoneAlert, type Instance, type PhoneWatch } from "@/lib/api";
import { toast } from "@/hooks/use-toast";

// Phone offline alerts: the status lines on an instance card and the settings
// dialog behind its bell button. The rules live in backend/src/services/phoneWatchLogic.ts.

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const CUTOFF_DAYS = 14;
const REMINDER_FROM_DAY = 10;

function fmtSpan(ms: number): string {
  const plural = (n: number, w: string) => `${n} ${w}${n === 1 ? "" : "s"}`;
  const mins = Math.max(1, Math.floor(ms / MIN));
  if (mins < 60) return plural(mins, "minute");
  const hours = Math.floor(mins / 60);
  if (hours < 24) return plural(hours, "hour");
  const days = Math.floor(hours / 24);
  const rest = hours % 24;
  return days >= 3 || rest === 0 ? plural(days, "day") : `${plural(days, "day")} ${plural(rest, "hour")}`;
}

export function fmtPhone(digits: string): string {
  return digits.startsWith("972") && digits.length === 12
    ? `+972 ${digits.slice(3, 5)}-${digits.slice(5, 8)}-${digits.slice(8)}`
    : `+${digits}`;
}

const fmtWhen = (iso: string) =>
  new Date(iso).toLocaleString("en-GB", { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });

const errorOf = (err: unknown, fallback: string) =>
  (err as { response?: { data?: { error?: string } } })?.response?.data?.error ?? fallback;

/** "seen": is the phone online. "alerts": who gets alerts, and the last one sent while offline. */
export function PhoneWatchLines({ watch, part }: { watch: PhoneWatch; part: "seen" | "alerts" }) {
  const now = Date.now();
  if (part === "seen") {
    if (watch.offline && watch.offlineSince) {
      const since = new Date(watch.offlineSince).getTime();
      const left = since + CUTOFF_DAYS * DAY - now;
      return (
        <p className="flex items-center gap-1.5 text-xs font-semibold text-red-700">
          <Smartphone className="h-3 w-3 shrink-0" aria-hidden="true" />
          Phone offline for {fmtSpan(now - since)} ·{" "}
          {left > 0 ? `WhatsApp disconnects in about ${Math.ceil(left / DAY)} day${Math.ceil(left / DAY) === 1 ? "" : "s"}` : "the 14 days are up"}
        </p>
      );
    }
    if (watch.lastSeenAt) {
      const ago = now - new Date(watch.lastSeenAt).getTime();
      return (
        <p className="flex items-center gap-1.5 text-xs text-green-700">
          <Smartphone className="h-3 w-3 shrink-0" aria-hidden="true" />
          Phone last seen online {ago < 2 * MIN ? "just now" : `${fmtSpan(ago)} ago`}
        </p>
      );
    }
    return watch.checking ? (
      <p className="flex items-center gap-1.5 text-xs text-muted-foreground">
        <Smartphone className="h-3 w-3 shrink-0" aria-hidden="true" />
        Checking whether the phone is online…
      </p>
    ) : null;
  }

  const s = watch.settings;
  const a = watch.lastAlert;
  return (
    <>
      {s.enabled && s.phones.length > 0 && (
        <p className="flex items-center gap-1.5 text-xs text-slate-700">
          <Bell className="h-3 w-3 shrink-0 text-green-600" aria-hidden="true" />
          Alerts to {s.phones.map(fmtPhone).join(", ")}
          {s.dailyEnabled ? ` · daily reminder at ${s.dailyTime}` : ""}
        </p>
      )}
      {watch.offline && a && (a.kind === "offline" || a.kind === "reminder") && (
        <p className="rounded-md border border-orange-200 bg-orange-50 px-2 py-1.5 text-xs text-orange-800">
          {a.kind === "reminder" ? "Reminder" : "Offline alert"} sent {fmtWhen(a.at)} to {a.to.map(fmtPhone).join(", ")}
        </p>
      )}
    </>
  );
}

function Previews({ slug, phone, offline, hours, daily, time, back }: {
  slug: string; phone: string | null; offline: boolean; hours: number; daily: boolean; time: string; back: boolean;
}) {
  const num = phone ? `+${phone}` : "the instance's number";
  const items: { title: string; body: string }[] = [];
  if (offline) items.push({
    title: `⚠️ Botsab: the phone of ${slug} is offline`,
    body: `WhatsApp on ${num} hasn't been online for ${fmtSpan(hours * HOUR)}.\nBotsab still sends, but after 14 days offline WhatsApp disconnects it and SocioBird posts will fail.\nTurn the phone on and open WhatsApp.`,
  });
  if (daily) items.push({
    title: `⏰ Botsab: day 11 of 14 (sent daily at ${time})`,
    body: `The phone of ${slug} (${num}) hasn't been online for 11 days.\nIn about 3 days WhatsApp will disconnect Botsab and SocioBird posts will fail.\nOpen WhatsApp on the phone today.`,
  });
  if (back) items.push({ title: `✅ Botsab: the phone of ${slug} is back online`, body: "It was offline for 2 days 4 hours." });
  return (
    <div className="flex flex-col gap-2 rounded-lg bg-[#efeae2] p-3">
      {items.length === 0 && <span className="text-sm text-slate-600">No alert selected.</span>}
      {items.map((p) => (
        <div key={p.title} className="max-w-[420px] rounded-lg bg-white px-2.5 py-2 text-[13px] leading-snug shadow-sm">
          <strong className="block">{p.title}</strong>
          <span className="whitespace-pre-line">{p.body}</span>
        </div>
      ))}
    </div>
  );
}

const CHECK = "h-4 w-4 shrink-0 accent-green-600";
const SELECT = "h-8 rounded-md border border-input bg-background px-1.5 text-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring";
const HINT = "ml-6 -mt-1.5 text-xs text-muted-foreground";

export function PhoneAlertDialog({ instance, onClose, onSaved }: { instance: Instance; onClose: () => void; onSaved: () => void }) {
  const cur = instance.phoneWatch?.settings;
  const [enabled, setEnabled] = useState(cur?.enabled ?? true);
  const [phones, setPhones] = useState((cur?.phones ?? []).join(", "));
  const [offline, setOffline] = useState(cur?.offlineEnabled ?? true);
  const [hours, setHours] = useState(cur?.offlineHours ?? 3);
  const [daily, setDaily] = useState(cur?.dailyEnabled ?? true);
  const [time, setTime] = useState(cur?.dailyTime ?? "10:00");
  const [back, setBack] = useState(cur?.backEnabled ?? true);
  const [saving, setSaving] = useState(false);
  const [testing, setTesting] = useState(false);
  const [testResult, setTestResult] = useState<string | null>(null);
  const timezone = instance.phoneWatch?.timezone;
  const touch = () => setTestResult(null);

  async function handleSave(e: React.FormEvent) {
    e.preventDefault();
    setSaving(true);
    try {
      await savePhoneAlert(instance.id, {
        enabled, phones, offlineEnabled: offline, offlineHours: hours, dailyEnabled: daily, dailyTime: time, backEnabled: back,
      });
      toast({ title: enabled ? "Phone offline alerts saved" : "Phone offline alerts turned off" });
      onSaved();
    } catch (err) {
      toast({ title: "Error", description: errorOf(err, "Failed to save"), variant: "destructive" });
    } finally {
      setSaving(false);
    }
  }

  async function handleTest() {
    setTesting(true);
    setTestResult(null);
    try {
      const { data } = await testPhoneAlert(instance.id, phones);
      setTestResult(
        `Test alert sent from ${instance.slug} to ${data.sent.map(fmtPhone).join(", ")}.` +
        (data.failed.length ? ` Failed: ${data.failed.map((f) => fmtPhone(f.phone)).join(", ")}.` : "")
      );
    } catch (err) {
      toast({ title: "Test alert failed", description: errorOf(err, "Send failed"), variant: "destructive" });
    } finally {
      setTesting(false);
    }
  }

  return (
    <Dialog open onOpenChange={(open) => { if (!open) onClose(); }}>
      <DialogContent className="max-h-[90vh] overflow-y-auto sm:max-w-xl">
        <DialogHeader>
          <DialogTitle>Phone offline alerts — {instance.slug}</DialogTitle>
          <DialogDescription>
            Botsab keeps sending while the phone is off, but WhatsApp disconnects it after the phone has been offline for 14 days.
            These alerts are sent from {instance.slug} itself.
          </DialogDescription>
        </DialogHeader>
        <form onSubmit={handleSave} className="space-y-5">
          <label className="flex items-center gap-2.5 text-sm font-medium">
            <input type="checkbox" className={CHECK} checked={enabled} onChange={(e) => { setEnabled(e.target.checked); touch(); }} />
            Alert me when the phone of {instance.slug} is offline
          </label>

          <div className="space-y-1.5">
            <Label htmlFor="alert-phones">Phone numbers to alert</Label>
            <Input
              id="alert-phones"
              placeholder="972501234567"
              aria-describedby="alert-phones-hint"
              className="placeholder:text-slate-400"
              value={phones}
              onChange={(e) => { setPhones(e.target.value); touch(); }}
            />
            <p id="alert-phones-hint" className="text-xs text-muted-foreground">
              Country code first, without + and without the leading 0: 972501234567. Typing +972 50-123-4567 or 050-1234567
              also works, Botsab converts it. Separate several numbers with commas. Use a different phone from the one that is offline.
            </p>
          </div>

          <fieldset className="space-y-3">
            <legend className="mb-2 text-sm font-medium">When to alert</legend>
            <div className="flex flex-wrap items-center gap-2.5 text-sm">
              <input id="alert-offline" type="checkbox" className={CHECK} checked={offline} onChange={(e) => { setOffline(e.target.checked); touch(); }} />
              <label htmlFor="alert-offline">Phone offline for more than</label>
              <select aria-label="Hours offline" className={SELECT} value={hours} onChange={(e) => { setHours(Number(e.target.value)); touch(); }}>
                {[1, 3, 6, 12, 24].map((h) => <option key={h} value={h}>{h} hour{h === 1 ? "" : "s"}</option>)}
              </select>
            </div>
            <p className={HINT}>An early heads-up: one message when the phone has been offline that long, then no repeats.</p>

            <div className="flex flex-wrap items-center gap-2.5 text-sm">
              <input id="alert-daily" type="checkbox" className={CHECK} checked={daily} onChange={(e) => { setDaily(e.target.checked); touch(); }} />
              <label htmlFor="alert-daily">Daily reminder from day {REMINDER_FROM_DAY} of {CUTOFF_DAYS}, at</label>
              <input aria-label="Reminder time" type="time" className={SELECT} value={time} onChange={(e) => { setTime(e.target.value); touch(); }} required />
            </div>
            <p className={HINT}>So you don't miss the 14-day cutoff: nothing on days 1–9, then one message a day on days 10–13 with the days left.</p>

            <label className="flex items-center gap-2.5 text-sm">
              <input type="checkbox" className={CHECK} checked={back} onChange={(e) => { setBack(e.target.checked); touch(); }} />
              Also tell me when the phone is back online
            </label>
            <p className={HINT}>One message when it's back, only if an alert was sent while it was offline.</p>

            <p className="text-xs text-muted-foreground">
              Botsab checks the phone about once an hour, so times can be up to an hour off. Day 10 is counted from the last time
              the phone was seen online. When the phone comes back, everything resets: the 14 days start over.
              {timezone ? ` Times are in ${timezone}.` : ""}
            </p>
          </fieldset>

          <div className="space-y-1.5">
            <span className="text-sm font-medium">Message preview</span>
            <Previews slug={instance.slug} phone={instance.phoneNumber} offline={offline} hours={hours} daily={daily} time={time} back={back} />
          </div>

          {testResult && (
            <p role="status" className="rounded-md border border-green-200 bg-green-50 px-3 py-2 text-sm text-green-800">{testResult}</p>
          )}

          <div className="flex gap-2">
            <Button type="button" variant="outline" disabled={testing || saving || !phones.trim()} onClick={handleTest}>
              {testing ? "Sending…" : "Send test alert"}
            </Button>
            <Button type="submit" className="flex-1" disabled={saving || testing}>
              {saving ? "Saving…" : "Save"}
            </Button>
          </div>
        </form>
      </DialogContent>
    </Dialog>
  );
}

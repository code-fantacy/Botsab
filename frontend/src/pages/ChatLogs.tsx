import { useEffect, useMemo, useState, type ReactNode } from "react";
import { keepPreviousData, useQuery } from "@tanstack/react-query";
import { ArrowDown, ArrowUp, Ban, Check, CheckCheck, ChevronLeft, ChevronRight, Download, FileText, Filter, MessageSquareText, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { toast } from "@/hooks/use-toast";
import { cn } from "@/lib/utils";
import {
  exportChatLogs,
  getChatLog,
  listChatLogs,
  type ChatLog,
  type ChatLogFilters,
  type ChatLogRecipient,
} from "@/lib/api";

// ── Formatting ───────────────────────────────────────────────────────────────

const TZ = Intl.DateTimeFormat().resolvedOptions().timeZone;
const PAGE_SIZE = 50;

const TYPE_LABEL: Record<string, string> = {
  text: "Text", image: "Image", video: "Video", document: "Document", audio: "Audio",
  sticker: "Sticker", poll: "Poll", location: "Location", contact: "Contact", other: "Other",
};
const SOURCE_LABEL: Record<string, string> = { api: "API", ui: "Web UI", campaign: "Campaign", mcp: "MCP", other: "Other" };

const fmtDate = (iso: string) => new Date(iso).toLocaleDateString("en-GB");
const fmtTime = (iso: string, seconds = true) =>
  new Date(iso).toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit", ...(seconds ? { second: "2-digit" } : {}), hour12: false });
const fmtStamp = (iso: string | null) => (iso ? `${fmtDate(iso)} ${fmtTime(iso)}` : "—");

function fmtPhone(digits: string | null): string | null {
  if (!digits) return null;
  if (digits.startsWith("972") && digits.length === 12) return `+972 ${digits.slice(3, 5)}-${digits.slice(5, 8)}-${digits.slice(8)}`;
  return `+${digits}`;
}

function recipientLine(l: ChatLog): string {
  if (l.isGroup) return l.groupSize ? `Group · ${l.groupSize} members` : "Group";
  return fmtPhone(l.toPhone) ?? l.toJid;
}

function recipientName(l: ChatLog): string {
  return l.toName ?? (l.isGroup ? "Group" : fmtPhone(l.toPhone) ?? l.toJid);
}

function sourceSub(l: ChatLog): string {
  return l.sourceDetail ?? "";
}

const DELETED_VIA: Record<string, string> = { "wa-web": "from the WhatsApp Web page", phone: "from the phone" };

/** Grey badge for a message deleted for everyone; Chat Logs keeps its text. */
function DeletedBadge() {
  return (
    <span className="inline-flex shrink-0 items-center gap-1 whitespace-nowrap rounded-full border border-slate-300 bg-slate-100 px-2 py-0.5 text-[11px] font-semibold text-slate-600">
      <Ban className="h-3 w-3" aria-hidden="true" /> Deleted for everyone
    </span>
  );
}

function preview(l: ChatLog): string {
  const media = l.type !== "text" ? `[${TYPE_LABEL[l.type] ?? l.type}] ` : "";
  return media + (l.content ?? l.mediaName ?? "");
}

function initials(name: string): string {
  return name.split(/\s+/).filter(Boolean).map((w) => w[0]).join("").slice(0, 2).toUpperCase() || "?";
}

function useDebounced<T>(value: T, ms: number): T {
  const [v, setV] = useState(value);
  useEffect(() => {
    const t = setTimeout(() => setV(value), ms);
    return () => clearTimeout(t);
  }, [value, ms]);
  return v;
}

// ── Columns ──────────────────────────────────────────────────────────────────

type FilterKey = keyof ChatLogFilters;
type Column = {
  key: string;
  label: string;
  width?: string;
  kind: "range" | "text" | "select";
  inputType?: "date" | "time";
  f1: FilterKey;
  f2?: FilterKey;
  placeholder?: string;
  asc: string;
  desc: string;
  options?: [string, string][];
};

const COLUMNS: Column[] = [
  { key: "date", label: "Date", width: "w-[120px]", kind: "range", inputType: "date", f1: "dateFrom", f2: "dateTo", asc: "Oldest", desc: "Newest" },
  { key: "time", label: "Time", width: "w-[110px]", kind: "range", inputType: "time", f1: "timeFrom", f2: "timeTo", asc: "Earliest", desc: "Latest" },
  { key: "to", label: "To", width: "w-[210px]", kind: "text", f1: "to", placeholder: "Name or number", asc: "A–Z", desc: "Z–A" },
  {
    key: "type", label: "Type", width: "w-[100px]", kind: "select", f1: "type", asc: "A–Z", desc: "Z–A",
    options: [["", "All"], ["text", "Text"], ["image", "Image"], ["video", "Video"], ["document", "Document"], ["audio", "Audio"]],
  },
  {
    key: "source", label: "Source", width: "w-[150px]", kind: "select", f1: "source", asc: "A–Z", desc: "Z–A",
    options: [["", "All"], ["api", "API"], ["ui", "Web UI"], ["campaign", "Campaign"], ["mcp", "MCP"]],
  },
  { key: "content", label: "Message", kind: "text", f1: "content", placeholder: "Search in content", asc: "A–Z", desc: "Z–A" },
  {
    key: "sent", label: "Sent", width: "w-[100px]", kind: "select", f1: "sent", asc: "Failed first", desc: "Sent first",
    options: [["", "All"], ["ok", "Sent"], ["failed", "Failed"]],
  },
  {
    key: "receipt", label: "Received / Read", width: "w-[180px]", kind: "select", f1: "receipt", asc: "Least first", desc: "Read first",
    options: [["", "All"], ["read", "Read"], ["delivered", "Delivered, not read"], ["pending", "Not delivered yet"], ["none", "No receipt (failed)"]],
  },
];

const OPTION_LABEL = new Map<string, string>();
COLUMNS.forEach((c) => c.options?.forEach(([v, l]) => OPTION_LABEL.set(`${c.f1}:${v}`, l)));

// ── Small pieces ─────────────────────────────────────────────────────────────

function DoubleTick({ className }: { className?: string }) {
  return <CheckCheck className={cn("h-4 w-4", className)} aria-hidden="true" />;
}

function ReceiptCell({ log, onOpen }: { log: ChatLog; onOpen: () => void }) {
  if (log.status === "failed") return <span className="px-1.5 text-muted-foreground">—</span>;
  let body: ReactNode;
  if (log.status === "read") {
    body = (
      <>
        <DoubleTick className="text-blue-600" />
        <span className="font-medium text-blue-700">
          {log.isGroup ? `Read by ${log.readCount}${log.groupSize ? `/${log.groupSize}` : ""}` : `Read ${log.readAt ? fmtTime(log.readAt, false) : ""}`}
        </span>
      </>
    );
  } else if (log.status === "delivered") {
    body = (
      <>
        <DoubleTick className="text-slate-500" />
        <span>{log.isGroup ? `Delivered to ${log.deliveredCount}` : "Delivered"}</span>
      </>
    );
  } else {
    body = (
      <>
        <Check className="h-4 w-4 text-slate-500" aria-hidden="true" />
        <span>Not delivered yet</span>
      </>
    );
  }
  return (
    <button
      type="button"
      onClick={onOpen}
      title="See who received and read it"
      className="inline-flex items-center gap-1.5 rounded-md px-1.5 py-1 text-slate-600 hover:bg-muted"
    >
      {body}
      <ChevronRight className="h-3.5 w-3.5 text-slate-400" aria-hidden="true" />
    </button>
  );
}

function SentBadge({ failed }: { failed: boolean }) {
  return failed ? (
    <span className="inline-flex items-center gap-1 rounded-full border border-red-200 bg-red-50 px-2 py-0.5 text-xs font-semibold text-red-700">
      <X className="h-3 w-3" aria-hidden="true" /> Failed
    </span>
  ) : (
    <span className="inline-flex items-center gap-1 rounded-full border border-green-200 bg-green-50 px-2 py-0.5 text-xs font-semibold text-green-700">
      <Check className="h-3 w-3" aria-hidden="true" /> Sent
    </span>
  );
}

function ColumnPopover({
  col, filters, setFilter, onSort, onClose, alignRight, inline = false,
}: {
  col: Column;
  filters: ChatLogFilters;
  setFilter: (patch: ChatLogFilters) => void;
  onSort: (dir: "asc" | "desc") => void;
  onClose: () => void;
  alignRight: boolean;
  /** In the phone filter dialog: in the flow instead of floating under the header */
  inline?: boolean;
}) {
  const input = "h-9 w-full rounded-md border border-input bg-background px-2 text-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring";
  return (
    <div
      className={cn(
        "flex flex-col gap-2.5 text-left font-normal",
        inline
          ? "w-full"
          : cn("absolute top-full z-30 mt-1 w-64 rounded-lg border bg-popover p-3 shadow-lg", alignRight ? "right-1" : "left-1")
      )}
      onKeyDown={(e) => e.key === "Escape" && onClose()}
    >
      <div className="text-[11px] font-semibold tracking-wide text-muted-foreground">SORT</div>
      <div className="flex gap-1.5">
        <Button size="sm" variant="outline" className="flex-1" onClick={() => onSort("asc")}>
          <ArrowUp /> {col.asc}
        </Button>
        <Button size="sm" variant="outline" className="flex-1" onClick={() => onSort("desc")}>
          <ArrowDown /> {col.desc}
        </Button>
      </div>
      <div className="text-[11px] font-semibold tracking-wide text-muted-foreground">FILTER</div>
      {col.kind === "range" && (
        <div className="flex flex-col gap-1.5">
          <label className="text-xs text-muted-foreground">
            From
            <input className={input} type={col.inputType} value={filters[col.f1] ?? ""} onChange={(e) => setFilter({ [col.f1]: e.target.value })} />
          </label>
          <label className="text-xs text-muted-foreground">
            To
            <input className={input} type={col.inputType} value={filters[col.f2!] ?? ""} onChange={(e) => setFilter({ [col.f2!]: e.target.value })} />
          </label>
        </div>
      )}
      {col.kind === "text" && (
        <input
          className={input}
          type="search"
          autoFocus={!inline}
          placeholder={col.placeholder}
          aria-label={col.placeholder}
          value={filters[col.f1] ?? ""}
          onChange={(e) => setFilter({ [col.f1]: e.target.value })}
          onKeyDown={(e) => e.key === "Enter" && onClose()}
        />
      )}
      {col.kind === "select" && (
        <select className={input} aria-label={col.label} value={filters[col.f1] ?? ""} onChange={(e) => setFilter({ [col.f1]: e.target.value })}>
          {col.options!.map(([v, l]) => (
            <option key={v} value={v}>{l}</option>
          ))}
        </select>
      )}
      <div className="flex items-center justify-between">
        <button
          type="button"
          className="text-sm text-muted-foreground underline"
          onClick={() => setFilter(col.f2 ? { [col.f1]: "", [col.f2]: "" } : { [col.f1]: "" })}
        >
          Clear
        </button>
        <Button size="sm" onClick={onClose}>Done</Button>
      </div>
    </div>
  );
}

// ── Dialogs ──────────────────────────────────────────────────────────────────

function MessageDialog({ row, onClose }: { row: ChatLog; onClose: () => void }) {
  // The list carries a shortened preview; fetch the whole message
  const { data } = useQuery({ queryKey: ["chat-log", row.id], queryFn: () => getChatLog(row.id).then((r) => r.data) });
  const l = data?.log ?? row;
  return (
    <Dialog open onOpenChange={(o) => !o && onClose()}>
      <DialogContent className="max-h-[90vh] max-w-xl overflow-y-auto">
        <DialogHeader>
          <DialogTitle>Message to {l.toName ?? recipientLine(l)}</DialogTitle>
          <p className="text-sm text-muted-foreground">{recipientLine(l)}</p>
        </DialogHeader>
        {l.deletedAt && (
          <div className="rounded-lg border border-slate-300 bg-slate-100 px-3 py-2.5 text-sm leading-snug text-slate-700">
            <span className="inline-flex items-center gap-1.5 font-semibold"><Ban className="h-4 w-4" aria-hidden="true" /> Deleted for everyone</span>{" "}
            on {fmtStamp(l.deletedAt)}{l.deletedVia ? `, ${DELETED_VIA[l.deletedVia] ?? l.deletedVia}` : ""}.
            <br />
            Below is the message as it was sent. {l.isGroup ? "The group members no longer see it." : `${l.toName ?? "The recipient"} no longer sees it.`}
          </div>
        )}
        <div className="flex justify-end rounded-lg bg-[#efeae2] p-4">
          <div className="max-w-[85%] rounded-lg bg-[#d9fdd3] px-2.5 pb-1.5 pt-2 shadow-sm">
            {l.type !== "text" && (
              <div className="mb-1.5 flex items-center gap-2.5 rounded-md bg-[#c8f0c0] p-3 text-sm text-green-900">
                <FileText className="h-5 w-5 shrink-0" aria-hidden="true" />
                <span><b>{TYPE_LABEL[l.type] ?? l.type}</b>{l.mediaName ? ` · ${l.mediaName}` : ""}</span>
              </div>
            )}
            {l.content && (
              <div dir="auto" className="whitespace-pre-wrap text-sm leading-relaxed text-[#111b21]">{l.content}</div>
            )}
            <div className="mt-0.5 text-right text-[11px] text-[#3b5249]">{fmtTime(l.sentAt, false)}</div>
          </div>
        </div>
        {l.status === "failed" && (
          <div className="rounded-lg border border-red-200 bg-red-50 px-3 py-2.5 text-sm text-red-800">
            <b>Not sent:</b> {l.error ?? "Unknown error"}
          </div>
        )}
        <dl className="grid grid-cols-2 gap-x-4 gap-y-2.5 text-sm">
          <div><dt className="text-muted-foreground">Sent at</dt><dd>{fmtStamp(l.sentAt)}</dd></div>
          <div><dt className="text-muted-foreground">Delivered</dt><dd>{fmtStamp(l.deliveredAt)}</dd></div>
          <div>
            <dt className="text-muted-foreground">Read</dt>
            <dd>{l.isGroup && l.readCount ? `${l.readCount} members · first at ${fmtTime(l.readAt!)}` : fmtStamp(l.readAt)}</dd>
          </div>
          <div><dt className="text-muted-foreground">Type</dt><dd>{TYPE_LABEL[l.type] ?? l.type}</dd></div>
          <div><dt className="text-muted-foreground">Source</dt><dd>{SOURCE_LABEL[l.source] ?? l.source}{l.sourceDetail ? ` · ${l.sourceDetail}` : ""}</dd></div>
          <div><dt className="text-muted-foreground">Instance</dt><dd className="font-mono">{l.instanceId}</dd></div>
          {l.deletedAt && (
            <div><dt className="text-muted-foreground">Deleted</dt><dd>For everyone · {fmtStamp(l.deletedAt)}</dd></div>
          )}
          {l.waMessageId && (
            <div className="col-span-2"><dt className="text-muted-foreground">WhatsApp message ID</dt><dd className="font-mono text-xs">{l.waMessageId}</dd></div>
          )}
        </dl>
      </DialogContent>
    </Dialog>
  );
}

function RecipientRow({ r, time, sub }: { r: ChatLogRecipient; time: string; sub: string }) {
  const name = r.name ?? fmtPhone(r.phone) ?? "Hidden number";
  return (
    <div className="flex items-center gap-3 border-b border-slate-100 py-2">
      <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full bg-slate-200 text-sm font-semibold text-slate-700">{initials(name)}</div>
      <div className="min-w-0 flex-1">
        <div className="truncate text-sm font-medium">{name}</div>
        <div className="text-xs tabular-nums text-muted-foreground">{r.name ? fmtPhone(r.phone) ?? "" : ""}</div>
      </div>
      <div className="text-right text-xs tabular-nums text-slate-600">
        <div>{time}</div>
        <div className="text-muted-foreground">{sub}</div>
      </div>
    </div>
  );
}

function ReceiptsDialog({ row, onClose }: { row: ChatLog; onClose: () => void }) {
  // Receipts keep arriving from WhatsApp: refresh while the dialog is open
  const { data, isLoading } = useQuery({
    queryKey: ["chat-log", row.id],
    queryFn: () => getChatLog(row.id).then((r) => r.data),
    refetchInterval: 5000,
  });
  const l = data?.log ?? row;
  const recipients = data?.recipients ?? [];
  const read = recipients.filter((r) => r.readAt).sort((a, b) => a.readAt!.localeCompare(b.readAt!));
  const delivered = recipients.filter((r) => !r.readAt && r.deliveredAt);
  const pending = recipients.filter((r) => !r.readAt && !r.deliveredAt);
  const stamps = recipients.flatMap((r) => [r.readAt, r.deliveredAt]).filter((s): s is string => !!s).sort();
  const last = stamps[stamps.length - 1];

  const sections = [
    { key: "read", title: l.isGroup ? "READ BY" : "READ", icon: <DoubleTick className="text-blue-600" />, list: read,
      time: (r: ChatLogRecipient) => fmtStamp(r.readAt), sub: (r: ChatLogRecipient) => (r.deliveredAt ? `Delivered ${fmtTime(r.deliveredAt)}` : "") },
    { key: "delivered", title: l.isGroup ? "DELIVERED TO" : "DELIVERED", icon: <DoubleTick className="text-slate-500" />, list: delivered,
      time: (r: ChatLogRecipient) => fmtStamp(r.deliveredAt), sub: () => "Not read yet" },
    { key: "pending", title: "NOT DELIVERED YET", icon: <Check className="h-4 w-4 text-slate-500" aria-hidden="true" />, list: pending,
      time: () => "—", sub: () => (l.isGroup ? "Not delivered yet" : "Phone offline or not reachable") },
  ].filter((s) => s.list.length > 0);

  return (
    <Dialog open onOpenChange={(o) => !o && onClose()}>
      <DialogContent className="flex max-h-[90vh] max-w-md flex-col gap-0 p-0">
        <DialogHeader className="border-b px-6 pb-3 pt-5">
          <DialogTitle>Message info</DialogTitle>
          <p className="text-sm text-muted-foreground">{l.toName ?? recipientLine(l)} · sent {fmtDate(l.sentAt)} {fmtTime(l.sentAt, false)}</p>
          <p dir="auto" className="truncate text-sm text-slate-700">{preview(l)}</p>
          <p className="flex items-center gap-1.5 text-xs text-green-700">
            <span className="h-2 w-2 rounded-full bg-green-600" />
            Live from WhatsApp{last ? ` · last receipt ${fmtTime(last)}` : ""}
          </p>
        </DialogHeader>
        <div className="overflow-y-auto px-6 pb-5">
          {isLoading && <p className="py-4 text-sm text-muted-foreground">Loading…</p>}
          {data && !data.membersKnown && (
            <p className="mt-3 rounded-md bg-amber-50 px-3 py-2 text-xs text-amber-800">
              The member list is unavailable while the instance is disconnected; showing receipts received so far.
            </p>
          )}
          {data && sections.length === 0 && <p className="py-4 text-sm text-muted-foreground">No receipts yet.</p>}
          {sections.map((s) => (
            <div key={s.key} className="pt-3.5">
              <div className="mb-1.5 flex items-center gap-2 text-xs font-semibold tracking-wide text-slate-600">
                {s.icon} {s.title} ({s.list.length})
              </div>
              {s.list.map((r) => (
                <RecipientRow key={s.key + r.jid} r={r} time={s.time(r)} sub={s.sub(r)} />
              ))}
            </div>
          ))}
        </div>
      </DialogContent>
    </Dialog>
  );
}

// ── Page ─────────────────────────────────────────────────────────────────────

export function ChatLogs() {
  const [filters, setFilters] = useState<ChatLogFilters>({});
  const [sort, setSort] = useState<{ key: string; dir: "asc" | "desc" }>({ key: "date", dir: "desc" });
  const [page, setPage] = useState(1);
  const [openCol, setOpenCol] = useState<string | null>(null);
  const [message, setMessage] = useState<ChatLog | null>(null);
  const [receipts, setReceipts] = useState<ChatLog | null>(null);
  const [exporting, setExporting] = useState(false);
  // Phones: filters and sorting in a dialog instead of the column headers
  const [mobileFilters, setMobileFilters] = useState(false);
  const [mobileCol, setMobileCol] = useState(COLUMNS[0].key);

  const debounced = useDebounced(filters, 300);
  const query = { ...debounced, sort: sort.key, dir: sort.dir, page, pageSize: PAGE_SIZE, tz: TZ };

  const { data, isLoading, isError } = useQuery({
    queryKey: ["chat-logs", query],
    queryFn: () => listChatLogs(query).then((r) => r.data),
    placeholderData: keepPreviousData,
    refetchInterval: 15_000,
  });

  const setFilter = (patch: ChatLogFilters) => {
    setFilters((f) => ({ ...f, ...patch }));
    setPage(1);
  };
  const clearAll = () => {
    setFilters({});
    setPage(1);
  };

  const stats = data?.stats;
  const tiles = [
    { key: "all", label: "All messages", count: stats?.all, color: "text-foreground", active: false, toggle: () => setFilter({ sent: "", receipt: "" }) },
    { key: "sent", label: "Sent", count: stats?.sent, color: "text-green-700", active: filters.sent === "ok" && !filters.receipt,
      toggle: () => setFilter(filters.sent === "ok" && !filters.receipt ? { sent: "" } : { sent: "ok", receipt: "" }) },
    { key: "failed", label: "Failed", count: stats?.failed, color: "text-red-700", active: filters.sent === "failed",
      toggle: () => setFilter(filters.sent === "failed" ? { sent: "" } : { sent: "failed", receipt: "" }) },
    { key: "read", label: "Read (blue ticks)", count: stats?.read, color: "text-blue-700", active: filters.receipt === "read",
      toggle: () => setFilter(filters.receipt === "read" ? { receipt: "" } : { receipt: "read", sent: "" }) },
  ];

  const chips = useMemo(() => {
    const out: { label: string; clear: ChatLogFilters }[] = [];
    for (const c of COLUMNS) {
      if (c.kind === "range") {
        const a = filters[c.f1], b = filters[c.f2!];
        if (a || b) out.push({ label: `${c.label}: ${a || "…"} → ${b || "…"}`, clear: { [c.f1]: "", [c.f2!]: "" } });
      } else if (filters[c.f1]) {
        const v = filters[c.f1]!;
        out.push({ label: `${c.label}: ${c.kind === "select" ? OPTION_LABEL.get(`${c.f1}:${v}`) ?? v : `“${v}”`}`, clear: { [c.f1]: "" } });
      }
    }
    return out;
  }, [filters]);

  async function handleExport() {
    setExporting(true);
    try {
      const res = await exportChatLogs({ ...filters, sort: sort.key, dir: sort.dir, tz: TZ });
      const url = URL.createObjectURL(res.data);
      const a = document.createElement("a");
      a.href = url;
      a.download = `chat-logs-${new Date().toISOString().slice(0, 10)}.csv`;
      a.click();
      URL.revokeObjectURL(url);
    } catch {
      toast({ title: "Export failed", variant: "destructive" });
    } finally {
      setExporting(false);
    }
  }

  const items = data?.items ?? [];
  const total = data?.total ?? 0;
  const pages = Math.max(1, Math.ceil(total / PAGE_SIZE));
  const from = total === 0 ? 0 : (page - 1) * PAGE_SIZE + 1;
  const to = Math.min(page * PAGE_SIZE, total);

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-end justify-between gap-4">
        <div>
          <h1 className="flex items-center gap-2 text-2xl font-bold md:text-3xl">
            <MessageSquareText className="h-7 w-7" /> Chat Logs
          </h1>
          <p className="text-muted-foreground">
            Every message sent through Botsab, from the API (SocioBird), the web UI and campaigns. Kept for 12 months.
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-3">
          <span className="flex items-center gap-1.5 text-xs text-slate-600">
            <span className="h-2 w-2 rounded-full bg-green-600" /> Live · receipts update from the phone
          </span>
          <Button variant="outline" onClick={handleExport} disabled={exporting}>
            <Download /> {exporting ? "Exporting…" : "Export CSV"}
          </Button>
        </div>
      </div>

      <div className="grid grid-cols-2 gap-4 lg:grid-cols-4">
        {tiles.map((t) => (
          <button
            key={t.key}
            type="button"
            onClick={t.toggle}
            aria-pressed={t.active}
            className={cn(
              "rounded-lg p-4 text-left transition-colors hover:border-slate-400",
              t.active ? "border-2 border-primary bg-green-50" : "border bg-card"
            )}
          >
            <div className="flex items-center justify-between text-sm text-slate-600">
              {t.label}
              {t.active && <span className="text-[11px] font-semibold text-green-700">FILTERED ×</span>}
            </div>
            <div className={cn("mt-1 text-2xl font-bold", t.color)}>{t.count ?? "–"}</div>
          </button>
        ))}
      </div>

      {chips.length > 0 && (
        <div className="flex flex-wrap items-center gap-2">
          <span className="text-sm text-muted-foreground">Filters:</span>
          {chips.map((c) => (
            <button
              key={c.label}
              type="button"
              onClick={() => setFilter(c.clear)}
              aria-label={`Remove filter ${c.label}`}
              className="inline-flex h-7 items-center gap-1.5 rounded-full border border-green-200 bg-green-50 px-2.5 text-xs text-green-800"
            >
              {c.label} <X className="h-3 w-3" aria-hidden="true" />
            </button>
          ))}
          <button type="button" onClick={clearAll} className="text-xs text-slate-600 underline">Clear all</button>
        </div>
      )}

      {/* Phones: search, filters and a list of cards instead of the table */}
      <div className="flex gap-2 md:hidden">
        <input
          type="search"
          aria-label="Search in messages"
          placeholder="Search in messages"
          value={filters.content ?? ""}
          onChange={(e) => setFilter({ content: e.target.value })}
          className="h-11 min-w-0 flex-1 rounded-md border border-input bg-background px-3 text-[15px] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        />
        <Button variant="outline" className="h-11" onClick={() => setMobileFilters(true)}>
          <Filter /> Filters
        </Button>
      </div>
      <div className="space-y-2 md:hidden">
        {items.map((l) => (
          <div key={l.id} className="rounded-lg border bg-card">
            <button type="button" onClick={() => setMessage(l)} className="block w-full p-3 text-left">
              <div className="flex items-start justify-between gap-2">
                <div className="min-w-0">
                  <div className="flex flex-wrap items-center gap-1.5 font-medium">
                    {recipientName(l)}
                    {l.isGroup && (
                      <span className="rounded-full border bg-muted px-1.5 text-[10px] font-semibold text-slate-600">GROUP</span>
                    )}
                  </div>
                  {(l.toName || l.isGroup) && <div className="text-xs tabular-nums text-muted-foreground">{recipientLine(l)}</div>}
                </div>
                <SentBadge failed={l.status === "failed"} />
              </div>
              <p dir="auto" className={cn("mt-1.5 line-clamp-2 text-start text-sm text-slate-700", l.deletedAt && "text-slate-400 line-through")}>
                {preview(l) || <span className="text-muted-foreground">(no text)</span>}
              </p>
              {l.deletedAt && <div className="mt-1.5"><DeletedBadge /></div>}
              <p className="mt-1.5 text-xs text-muted-foreground">
                {fmtDate(l.sentAt)} {fmtTime(l.sentAt)} · {TYPE_LABEL[l.type] ?? l.type} · {SOURCE_LABEL[l.source] ?? l.source}
                {sourceSub(l) ? ` · ${sourceSub(l)}` : ""}
              </p>
            </button>
            {l.status !== "failed" && (
              <div className="border-t border-slate-100 px-1.5 py-1">
                <ReceiptCell log={l} onOpen={() => setReceipts(l)} />
              </div>
            )}
          </div>
        ))}
        {isLoading && <div className="p-10 text-center text-muted-foreground">Loading…</div>}
        {isError && <div className="p-10 text-center text-red-700">Could not load the chat logs.</div>}
        {!isLoading && !isError && items.length === 0 && (
          <div className="rounded-lg border p-10 text-center text-muted-foreground">
            {chips.length || filters.sent || filters.receipt ? "No messages match these filters." : "No messages yet. Messages sent from now on will appear here."}
          </div>
        )}
      </div>

      <div className="hidden min-h-[420px] overflow-x-auto rounded-lg border md:block">
        <table className="w-full min-w-[1120px] text-sm">
          <thead className="bg-muted/50">
            <tr className="border-b">
              {COLUMNS.map((c, i) => {
                const active = !!(filters[c.f1] || (c.f2 && filters[c.f2]));
                return (
                  <th key={c.key} className={cn("relative px-1.5 py-1.5 text-left font-medium", c.width)}>
                    <button
                      type="button"
                      aria-expanded={openCol === c.key}
                      onClick={() => setOpenCol(openCol === c.key ? null : c.key)}
                      className="inline-flex items-center gap-1.5 whitespace-nowrap rounded-md px-1.5 py-1.5 font-semibold text-slate-700 hover:bg-slate-100"
                    >
                      {c.label}
                      {sort.key === c.key && (sort.dir === "asc"
                        ? <ArrowUp className="h-3.5 w-3.5 text-slate-400" aria-label="sorted ascending" />
                        : <ArrowDown className="h-3.5 w-3.5 text-slate-400" aria-label="sorted descending" />)}
                      <Filter
                        className={cn("h-3.5 w-3.5", active ? "fill-green-600 text-green-600" : "text-slate-400")}
                        aria-label={active ? "filtered" : undefined}
                        aria-hidden={active ? undefined : true}
                      />
                    </button>
                    {openCol === c.key && (
                      <ColumnPopover
                        col={c}
                        filters={filters}
                        setFilter={setFilter}
                        onSort={(dir) => { setSort({ key: c.key, dir }); setPage(1); }}
                        onClose={() => setOpenCol(null)}
                        alignRight={i >= COLUMNS.length - 2}
                      />
                    )}
                  </th>
                );
              })}
            </tr>
          </thead>
          <tbody>
            {items.map((l) => (
              <tr key={l.id} className="border-b border-slate-100 hover:bg-muted/30">
                <td className="whitespace-nowrap px-3 py-2.5 text-slate-700">{fmtDate(l.sentAt)}</td>
                <td className="whitespace-nowrap px-3 py-2.5 tabular-nums text-slate-700">{fmtTime(l.sentAt)}</td>
                <td className="px-3 py-2.5">
                  <div className="flex items-center gap-1.5 font-medium">
                    {recipientName(l)}
                    {l.isGroup && (
                      <span className="rounded-full border bg-muted px-1.5 text-[10px] font-semibold text-slate-600">GROUP</span>
                    )}
                  </div>
                  {(l.toName || l.isGroup) && <div className="text-xs tabular-nums text-muted-foreground">{recipientLine(l)}</div>}
                </td>
                <td className="px-3 py-2.5 text-slate-700">{TYPE_LABEL[l.type] ?? l.type}</td>
                <td className="px-3 py-2.5">
                  <div className="text-slate-700">{SOURCE_LABEL[l.source] ?? l.source}</div>
                  <div className="text-xs text-muted-foreground">{sourceSub(l)}</div>
                </td>
                <td className="max-w-[320px] px-3 py-2.5">
                  <button
                    type="button"
                    dir="auto"
                    onClick={() => setMessage(l)}
                    className={cn(
                      "block w-full truncate text-start hover:text-green-700 hover:underline",
                      l.deletedAt && "text-slate-400 line-through"
                    )}
                  >
                    {preview(l) || <span className="text-muted-foreground">(no text)</span>}
                  </button>
                  {l.deletedAt && <div className="mt-1"><DeletedBadge /></div>}
                </td>
                <td className="whitespace-nowrap px-3 py-2.5"><SentBadge failed={l.status === "failed"} /></td>
                <td className="whitespace-nowrap px-1.5 py-1.5"><ReceiptCell log={l} onOpen={() => setReceipts(l)} /></td>
              </tr>
            ))}
          </tbody>
        </table>
        {isLoading && <div className="p-10 text-center text-muted-foreground">Loading…</div>}
        {isError && <div className="p-10 text-center text-red-700">Could not load the chat logs.</div>}
        {!isLoading && !isError && items.length === 0 && (
          <div className="p-10 text-center text-muted-foreground">
            {chips.length || filters.sent || filters.receipt ? "No messages match these filters." : "No messages yet. Messages sent from now on will appear here."}
          </div>
        )}
      </div>

      <div className="flex flex-wrap items-center justify-between gap-3 text-sm text-muted-foreground">
        <span>{total > 0 ? `Showing ${from}–${to} of ${total}` : ""}</span>
        <div className="flex items-center gap-2">
          <Button variant="outline" size="sm" disabled={page <= 1} onClick={() => setPage((p) => p - 1)}>
            <ChevronLeft /> Previous
          </Button>
          <span>Page {page} of {pages}</span>
          <Button variant="outline" size="sm" disabled={page >= pages} onClick={() => setPage((p) => p + 1)}>
            Next <ChevronRight />
          </Button>
        </div>
      </div>

      {openCol && (
        <button type="button" aria-label="Close filter" className="fixed inset-0 z-20 cursor-default" onClick={() => setOpenCol(null)} />
      )}
      {mobileFilters && (
        <Dialog open onOpenChange={(open) => { if (!open) setMobileFilters(false); }}>
          <DialogContent>
            <DialogHeader>
              <DialogTitle>Filter and sort</DialogTitle>
            </DialogHeader>
            <label className="flex flex-col gap-1 text-sm font-medium">
              Column
              <select
                className="h-11 rounded-md border border-input bg-background px-2 text-[15px]"
                value={mobileCol}
                onChange={(e) => setMobileCol(e.target.value)}
              >
                {COLUMNS.map((c) => <option key={c.key} value={c.key}>{c.label}</option>)}
              </select>
            </label>
            <ColumnPopover
              inline
              col={COLUMNS.find((c) => c.key === mobileCol) ?? COLUMNS[0]}
              filters={filters}
              setFilter={setFilter}
              onSort={(dir) => { setSort({ key: mobileCol, dir }); setPage(1); }}
              onClose={() => setMobileFilters(false)}
              alignRight={false}
            />
          </DialogContent>
        </Dialog>
      )}
      {message && <MessageDialog row={message} onClose={() => setMessage(null)} />}
      {receipts && <ReceiptsDialog row={receipts} onClose={() => setReceipts(null)} />}
    </div>
  );
}

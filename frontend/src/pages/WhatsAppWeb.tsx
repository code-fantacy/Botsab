import { useEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
  Check, CheckCheck, Clock, Download, FileText, Image as ImageIcon, Info, Loader2, MapPin, MessagesSquare,
  Mic, Pause, Play, Search, SendHorizontal, Sticker, UserRound, Users, Video, X, BarChart3, Contact, Pencil,
  Trash2, Ban,
} from "lucide-react";
import { WaText } from "@/lib/waFormat";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { toast } from "@/hooks/use-toast";
import { cn } from "@/lib/utils";
import {
  deleteWaMessage,
  editWaMessage,
  getWaGroupInfo,
  getWaMedia,
  getWaReceipts,
  listWaChats,
  listWaInstances,
  listWaMessages,
  markWaChatSeen,
  sendWaText,
  type WaChat,
  type WaMedia,
  type WaMessage,
  type WaRecipient,
  type WaStatus,
} from "@/lib/api";

// ── Formatting ───────────────────────────────────────────────────────────────

const INSTANCE_KEY = "waWeb.instance";

function fmtPhone(digits: string | null): string | null {
  if (!digits) return null;
  if (digits.startsWith("972") && digits.length === 12) return `+972 ${digits.slice(3, 5)}-${digits.slice(5, 8)}-${digits.slice(8)}`;
  return `+${digits}`;
}

const chatTitle = (c: Pick<WaChat, "name" | "phone" | "jid" | "isGroup">) =>
  c.name || fmtPhone(c.phone) || (c.isGroup ? "Group" : c.jid.split("@")[0]);

function initials(name: string): string {
  const words = name.replace(/[^\p{L}\p{N} ]/gu, " ").trim().split(/\s+/).filter(Boolean);
  if (words.length === 0) return "#";
  return words.slice(0, 2).map((w) => w[0]).join("").toUpperCase();
}

const AVATARS = [
  "bg-green-100 text-green-800", "bg-blue-100 text-blue-800", "bg-amber-100 text-amber-800",
  "bg-violet-100 text-violet-800", "bg-rose-100 text-rose-800", "bg-sky-100 text-sky-800",
];
function avatarClass(key: string): string {
  let h = 0;
  for (const ch of key) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
  return AVATARS[h % AVATARS.length];
}

const SENDER_COLORS = ["text-violet-700", "text-blue-700", "text-amber-700", "text-rose-700", "text-teal-700", "text-fuchsia-700"];
const senderColor = (key: string) => SENDER_COLORS[[...key].reduce((a, c) => (a * 31 + c.charCodeAt(0)) >>> 0, 0) % SENDER_COLORS.length];

const fmtTime = (iso: string) => new Date(iso).toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit", hour12: false });
const dayKey = (iso: string) => new Date(iso).toDateString();

function dayLabel(iso: string): string {
  const d = new Date(iso);
  const today = new Date();
  const yesterday = new Date();
  yesterday.setDate(today.getDate() - 1);
  if (d.toDateString() === today.toDateString()) return "Today";
  if (d.toDateString() === yesterday.toDateString()) return "Yesterday";
  if (today.getTime() - d.getTime() < 6 * 24 * 3600 * 1000) return d.toLocaleDateString("en-GB", { weekday: "long" });
  return d.toLocaleDateString("en-GB");
}

function listTime(iso: string | null): string {
  if (!iso) return "";
  const label = dayLabel(iso);
  if (label === "Today") return fmtTime(iso);
  return label.length > 10 ? new Date(iso).toLocaleDateString("en-GB") : label;
}

const fmtStamp = (iso: string | null) => (iso ? `${dayLabel(iso)} ${fmtTime(iso)}` : "—");

function fmtSize(bytes: number | null | undefined): string | null {
  if (!bytes) return null;
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

function fmtDuration(seconds: number | undefined): string {
  const s = Math.max(0, Math.round(seconds ?? 0));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
}

function apiError(err: unknown, fallback: string): string {
  const e = err as { response?: { data?: unknown } };
  const data = e.response?.data;
  if (data && typeof data === "object" && "error" in data && typeof (data as { error: unknown }).error === "string") {
    return (data as { error: string }).error;
  }
  return fallback;
}

// WhatsApp accepts edits for 15 minutes after sending (the server checks too)
const EDIT_WINDOW_MS = 15 * 60 * 1000;
function editBlockReason(m: WaMessage, connected: boolean): string | null {
  if (m.type === "deleted") return "This message was deleted.";
  if (m.type !== "text") return "Only text messages can be edited here.";
  if (Date.now() - new Date(m.ts).getTime() > EDIT_WINDOW_MS) {
    return "WhatsApp allows editing a message only within 15 minutes of sending it. This one was sent more than 15 minutes ago.";
  }
  if (!connected) return "The number is not connected, so the message cannot be edited now.";
  return null;
}

// Deleting our messages (the server checks too)
const DELETE_FOR_EVERYONE_MS = 48 * 60 * 60 * 1000;
function deleteBlockReason(m: WaMessage, connected: boolean): string | null {
  if (m.type === "deleted") return "This message was already deleted for everyone.";
  if (!connected) return "The number is not connected, so the message cannot be deleted now. It works again once the number reconnects.";
  return null;
}
function everyoneBlockReason(m: WaMessage): string | null {
  if (Date.now() - new Date(m.ts).getTime() > DELETE_FOR_EVERYONE_MS) {
    return "WhatsApp allows deleting for everyone for about 2 days after sending. This message is older, so you can only delete it for yourself.";
  }
  return null;
}

// Media files fetched once per page visit
const mediaCache = new Map<string, Promise<string>>();
function mediaUrl(instanceId: string, messageId: string): Promise<string> {
  const key = `${instanceId}:${messageId}`;
  let p = mediaCache.get(key);
  if (!p) {
    p = getWaMedia(instanceId, messageId).then(({ data }) => URL.createObjectURL(data));
    p.catch(() => mediaCache.delete(key));
    mediaCache.set(key, p);
  }
  return p;
}

async function mediaError(err: unknown): Promise<string> {
  const data = (err as { response?: { data?: unknown } }).response?.data;
  if (data instanceof Blob) {
    try {
      const parsed = JSON.parse(await data.text()) as { error?: string };
      if (parsed.error) return parsed.error;
    } catch { /* not JSON */ }
  }
  return "Could not load the file";
}

// ── Small pieces ─────────────────────────────────────────────────────────────

function Ticks({ status, className }: { status: WaStatus | null; className?: string }) {
  if (status === "pending") return <Clock className={cn("h-3 w-3 text-slate-500", className)} aria-label="Sending" />;
  if (status === "sent") return <Check className={cn("h-4 w-4 text-slate-500", className)} aria-label="Sent" />;
  if (status === "delivered") return <CheckCheck className={cn("h-4 w-4 text-slate-500", className)} aria-label="Delivered" />;
  if (status === "read") return <CheckCheck className={cn("h-4 w-4 text-blue-600", className)} aria-label="Read" />;
  return null;
}

function Avatar({ name, keyId, group, size = "md" }: { name: string; keyId: string; group?: boolean; size?: "sm" | "md" | "lg" }) {
  const dims = size === "lg" ? "h-16 w-16 text-xl" : size === "sm" ? "h-9 w-9 text-xs" : "h-11 w-11 text-sm";
  return (
    <span className={cn("flex shrink-0 items-center justify-center rounded-full font-semibold", dims, avatarClass(keyId))} aria-hidden="true">
      {group && !/\p{L}/u.test(name) ? <Users className="h-5 w-5" /> : initials(name)}
    </span>
  );
}

const TYPE_ICON: Record<string, ReactNode> = {
  image: <ImageIcon className="h-3.5 w-3.5 shrink-0" />,
  video: <Video className="h-3.5 w-3.5 shrink-0" />,
  voice: <Mic className="h-3.5 w-3.5 shrink-0" />,
  audio: <Mic className="h-3.5 w-3.5 shrink-0" />,
  document: <FileText className="h-3.5 w-3.5 shrink-0" />,
  sticker: <Sticker className="h-3.5 w-3.5 shrink-0" />,
  location: <MapPin className="h-3.5 w-3.5 shrink-0" />,
  contact: <Contact className="h-3.5 w-3.5 shrink-0" />,
  poll: <BarChart3 className="h-3.5 w-3.5 shrink-0" />,
};

// ── Page ─────────────────────────────────────────────────────────────────────

type Filter = "all" | "unread" | "groups";

export function WhatsAppWeb() {
  const qc = useQueryClient();
  const instances = useQuery({ queryKey: ["wa-instances"], queryFn: () => listWaInstances().then((r) => r.data), refetchInterval: 30_000 });
  const [instanceId, setInstanceId] = useState<string | null>(localStorage.getItem(INSTANCE_KEY));
  const [selected, setSelected] = useState<string | null>(null);
  const [search, setSearch] = useState("");
  const [debounced, setDebounced] = useState("");
  const [filter, setFilter] = useState<Filter>("all");
  const [infoOpen, setInfoOpen] = useState(false);
  const [receiptsFor, setReceiptsFor] = useState<WaMessage | null>(null);
  const [editing, setEditing] = useState<WaMessage | null>(null);
  const [deleting, setDeleting] = useState<WaMessage | null>(null);
  // Deleted here before the next reload: "me" hides the message, "everyone" shows it as deleted
  const [removed, setRemoved] = useState<Map<string, "me" | "everyone">>(new Map());
  const [viewer, setViewer] = useState<WaMessage | null>(null);

  // Default to the remembered instance, else the first connected one
  useEffect(() => {
    const list = instances.data;
    if (!list || list.length === 0) return;
    if (instanceId && list.some((i) => i.id === instanceId)) return;
    const next = (list.find((i) => i.status === "connected") ?? list[0]).id;
    setInstanceId(next);
  }, [instances.data, instanceId]);

  useEffect(() => {
    const t = setTimeout(() => setDebounced(search.trim()), 300);
    return () => clearTimeout(t);
  }, [search]);

  const instance = instances.data?.find((i) => i.id === instanceId) ?? null;
  const connected = instance?.status === "connected";

  const chats = useQuery({
    queryKey: ["wa-chats", instanceId, debounced],
    queryFn: () => listWaChats(instanceId!, debounced || undefined).then((r) => r.data),
    enabled: !!instanceId,
    refetchInterval: 5_000,
  });

  const shown = useMemo(
    () => (chats.data ?? []).filter((c) => filter === "all" || (filter === "unread" ? c.unread > 0 : c.isGroup)),
    [chats.data, filter]
  );
  const current = (chats.data ?? []).find((c) => c.jid === selected) ?? null;

  // Opening a chat resets Botsab's own unread count (WhatsApp is never told)
  useEffect(() => {
    if (!instanceId || !current || current.unread === 0) return;
    markWaChatSeen(instanceId, current.jid)
      .then(() => qc.invalidateQueries({ queryKey: ["wa-chats", instanceId] }))
      .catch(() => {});
  }, [instanceId, current?.jid, current?.unread, qc]); // eslint-disable-line react-hooks/exhaustive-deps

  function pickInstance(id: string) {
    localStorage.setItem(INSTANCE_KEY, id);
    setInstanceId(id);
    setSelected(null);
    setInfoOpen(false);
    setEditing(null);
  }

  function openChat(jid: string) {
    setSelected(jid);
    setInfoOpen(false);
    setEditing(null);
  }

  const unreadTotal = (chats.data ?? []).filter((c) => c.unread > 0).length;

  return (
    <div className="flex h-full flex-col gap-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-2xl font-bold">WhatsApp Web</h1>
          <p className="hidden text-sm text-muted-foreground sm:block">
            Visible to all Botsab users · Reading here never sends blue ticks
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-3">
          <label className="flex items-center gap-2 text-sm text-slate-600">
            Instance
            <select
              className="h-9 rounded-md border bg-background px-2 text-sm focus:outline-none focus:ring-2 focus:ring-primary"
              value={instanceId ?? ""}
              onChange={(e) => pickInstance(e.target.value)}
            >
              {(instances.data ?? []).map((i) => (
                <option key={i.id} value={i.id}>
                  {i.id}{i.phoneNumber ? ` · ${fmtPhone(i.phoneNumber)}` : ""}
                </option>
              ))}
            </select>
          </label>
          {instance && (
            <span
              className={cn(
                "inline-flex items-center gap-1.5 rounded-full border px-2.5 py-0.5 text-xs",
                connected ? "border-green-200 bg-green-50 text-green-700" : "border-amber-200 bg-amber-50 text-amber-800"
              )}
            >
              <span className={cn("h-2 w-2 rounded-full", connected ? "bg-green-600" : "bg-amber-500")} />
              {connected ? "Connected · live" : "Not connected · read only"}
            </span>
          )}
        </div>
      </div>

      {instances.data && instances.data.length === 0 ? (
        <div className="rounded-lg border p-10 text-center text-muted-foreground">No WhatsApp instances yet. Add one on the Instances page.</div>
      ) : (
        <div className="flex min-h-[calc(100dvh-13rem)] flex-1 overflow-hidden rounded-lg border bg-white md:min-h-[520px]">
          {/* Chat list */}
          <section aria-label="Chats" className={cn("flex w-full flex-col border-r md:w-[340px] md:shrink-0", selected && "hidden md:flex")}>
            <div className="space-y-2.5 border-b border-slate-100 p-3">
              <div className="flex h-9 items-center gap-2 rounded-lg bg-slate-100 px-2.5">
                <Search className="h-4 w-4 text-slate-500" aria-hidden="true" />
                <input
                  type="search"
                  aria-label="Search chats"
                  placeholder="Search chats and messages"
                  value={search}
                  onChange={(e) => setSearch(e.target.value)}
                  className="min-w-0 flex-1 bg-transparent text-sm outline-none"
                />
              </div>
              <div className="flex gap-1.5">
                {(["all", "unread", "groups"] as const).map((f) => (
                  <button
                    key={f}
                    type="button"
                    aria-pressed={filter === f}
                    onClick={() => setFilter(f)}
                    className={cn(
                      "h-7 rounded-full px-3 text-xs transition-colors",
                      filter === f ? "bg-green-100 font-semibold text-green-800" : "bg-slate-100 text-slate-600 hover:bg-slate-200"
                    )}
                  >
                    {f === "all" ? "All" : f === "unread" ? `Unread${unreadTotal ? ` (${unreadTotal})` : ""}` : "Groups"}
                  </button>
                ))}
              </div>
            </div>
            <div className="flex-1 overflow-y-auto">
              {chats.isLoading && <div className="flex justify-center p-8"><Loader2 className="h-5 w-5 animate-spin text-slate-400" /></div>}
              {shown.map((c) => (
                <ChatRow key={c.jid} chat={c} active={c.jid === selected} onOpen={() => openChat(c.jid)} />
              ))}
              {chats.data && shown.length === 0 && (
                <div className="p-8 text-center text-sm text-muted-foreground">
                  {debounced || filter !== "all"
                    ? "No chats found."
                    : "No chats yet. New messages appear here as they arrive; history starts from when WhatsApp Web was added."}
                </div>
              )}
            </div>
          </section>

          {/* Conversation */}
          <section aria-label="Conversation" className={cn("relative min-w-0 flex-1 flex-col bg-slate-50", selected ? "flex" : "hidden md:flex")}>
            {instanceId && current ? (
              <Conversation
                key={`${instanceId}:${current.jid}`}
                instanceId={instanceId}
                chat={current}
                connected={connected}
                onBack={() => setSelected(null)}
                onOpenInfo={() => setInfoOpen(true)}
                onReceipts={setReceiptsFor}
                editing={editing}
                onEditDone={() => setEditing(null)}
                onView={setViewer}
                removed={removed}
              />
            ) : (
              <div className="flex flex-1 flex-col items-center justify-center gap-3 p-8 text-center text-muted-foreground">
                <MessagesSquare className="h-12 w-12 text-slate-300" />
                <div className="text-base font-medium text-slate-600">Select a chat</div>
                <div className="max-w-sm text-sm">Read and reply to this number's WhatsApp chats. Opening a chat here does not mark it as read on the phone.</div>
              </div>
            )}
            {instanceId && current?.isGroup && infoOpen && (
              <GroupInfoPanel instanceId={instanceId} chat={current} onClose={() => setInfoOpen(false)} />
            )}
          </section>
        </div>
      )}

      {instanceId && receiptsFor && (
        <MessageInfoDialog
          instanceId={instanceId}
          message={receiptsFor}
          chatName={current ? chatTitle(current) : ""}
          editBlock={editBlockReason(receiptsFor, connected)}
          onEdit={() => { setEditing(receiptsFor); setReceiptsFor(null); }}
          deleteBlock={deleteBlockReason(receiptsFor, connected)}
          onDelete={() => { setDeleting(receiptsFor); setReceiptsFor(null); }}
          onClose={() => setReceiptsFor(null)}
        />
      )}
      {instanceId && deleting && (
        <DeleteMessageDialog
          instanceId={instanceId}
          message={deleting}
          chatName={current ? chatTitle(current) : ""}
          onDeleted={(scope) => {
            setRemoved((prev) => new Map(prev).set(deleting.id, scope));
            if (editing?.id === deleting.id) setEditing(null);
            void qc.invalidateQueries({ queryKey: ["wa-messages", instanceId] });
            void qc.invalidateQueries({ queryKey: ["wa-chats", instanceId] });
          }}
          onClose={() => setDeleting(null)}
        />
      )}
      {instanceId && viewer && (
        <MediaViewer instanceId={instanceId} message={viewer} chatName={current ? chatTitle(current) : ""} onClose={() => setViewer(null)} />
      )}
    </div>
  );
}

// ── Chat list row ────────────────────────────────────────────────────────────

function ChatRow({ chat, active, onOpen }: { chat: WaChat; active: boolean; onOpen: () => void }) {
  const title = chatTitle(chat);
  const last = chat.last;
  return (
    <button
      type="button"
      onClick={onOpen}
      className={cn(
        "flex w-full items-center gap-3 border-b border-slate-100 px-3.5 py-2.5 text-left transition-colors",
        active ? "bg-green-50" : "hover:bg-slate-50"
      )}
    >
      <Avatar name={title} keyId={chat.jid} group={chat.isGroup} />
      <span className="flex min-w-0 flex-1 flex-col gap-0.5">
        <span className="flex items-baseline justify-between gap-2">
          <span dir="auto" className="truncate text-[15px] font-semibold">{title}</span>
          <span className={cn("shrink-0 text-xs", chat.unread > 0 ? "font-semibold text-green-700" : "text-slate-500")}>{listTime(chat.lastAt)}</span>
        </span>
        <span className="flex items-center justify-between gap-2">
          <span dir="auto" className="flex min-w-0 items-center gap-1 text-[13px] text-slate-500">
            {last?.fromMe && last.type !== "deleted" && <Ticks status={last.status} className="shrink-0" />}
            {last && TYPE_ICON[last.type]}
            <span className="truncate">
              {last && last.type === "deleted" ? (
                <span className="italic">{last.fromMe ? "You deleted this message" : "This message was deleted"}</span>
              ) : (
                <>
                  {last && (last.fromMe ? "You: " : last.sender ? `${last.sender.split(" ")[0]}: ` : "")}
                  {last && <WaText text={last.preview} />}
                </>
              )}
            </span>
          </span>
          {chat.unread > 0 && (
            <span className="flex h-5 min-w-5 shrink-0 items-center justify-center rounded-full bg-green-600 px-1.5 text-[11px] font-bold text-white">
              {chat.unread}
            </span>
          )}
        </span>
      </span>
    </button>
  );
}

// ── Conversation ─────────────────────────────────────────────────────────────

type Pending = { tempId: string; text: string; ts: string; failed?: boolean };

function Conversation({
  instanceId, chat, connected, onBack, onOpenInfo, onReceipts, onView, editing, onEditDone, removed,
}: {
  instanceId: string;
  chat: WaChat;
  connected: boolean;
  onBack: () => void;
  onOpenInfo: () => void;
  onReceipts: (m: WaMessage) => void;
  editing: WaMessage | null;
  onEditDone: () => void;
  onView: (m: WaMessage) => void;
  removed: Map<string, "me" | "everyone">;
}) {
  const qc = useQueryClient();
  const latest = useQuery({
    queryKey: ["wa-messages", instanceId, chat.jid],
    queryFn: () => listWaMessages(instanceId, chat.jid).then((r) => r.data),
    // The chat list is polled every 5 s; reload right away when it shows a new
    // message or status, and now and then for ticks on older messages
    refetchInterval: 15_000,
  });
  const lastSignal = `${chat.lastAt}|${chat.last?.status}|${chat.last?.preview}`;
  const firstSignal = useRef(lastSignal);
  useEffect(() => {
    if (firstSignal.current === lastSignal) return;
    firstSignal.current = lastSignal;
    void qc.invalidateQueries({ queryKey: ["wa-messages", instanceId, chat.jid] });
  }, [lastSignal, qc, instanceId, chat.jid]);
  const [older, setOlder] = useState<WaMessage[]>([]);
  const [olderHasMore, setOlderHasMore] = useState<boolean | null>(null);
  const [loadingOlder, setLoadingOlder] = useState(false);
  const [draft, setDraft] = useState("");
  const [saving, setSaving] = useState(false);
  // Edit mode: the composer holds the message's text
  useEffect(() => {
    if (!editing) return;
    setDraft(editing.text ?? "");
    setTimeout(() => inputRef.current?.focus(), 0);
  }, [editing]);
  const [pending, setPending] = useState<Pending[]>([]);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const title = chatTitle(chat);

  const messages = useMemo(() => {
    const seen = new Set<string>();
    const all: WaMessage[] = [];
    for (const m of [...older, ...(latest.data?.messages ?? [])]) {
      if (seen.has(m.id)) continue;
      seen.add(m.id);
      const gone = removed.get(m.id);
      if (gone === "me") continue;
      all.push(gone === "everyone" ? { ...m, type: "deleted", text: null, media: null, thumb: null, hasFile: false } : m);
    }
    return all;
  }, [older, latest.data, removed]);
  const hasMore = olderHasMore ?? latest.data?.hasMore ?? false;

  async function loadOlder() {
    const first = messages[0];
    if (!first || loadingOlder) return;
    setLoadingOlder(true);
    try {
      const { data } = await listWaMessages(instanceId, chat.jid, first.ts);
      setOlder((prev) => [...data.messages, ...prev]);
      setOlderHasMore(data.hasMore);
    } catch (err) {
      toast({ title: "Could not load older messages", description: apiError(err, ""), variant: "destructive" });
    } finally {
      setLoadingOlder(false);
    }
  }

  function cancelEdit() {
    setDraft("");
    onEditDone();
  }

  async function saveEdit(m: WaMessage) {
    const text = draft.trim();
    if (!text || saving) return;
    setSaving(true);
    try {
      await editWaMessage(instanceId, m.id, text);
      setDraft("");
      onEditDone();
      // Older pages are kept apart: update the edited message there too
      setOlder((prev) => prev.map((x) => (x.id === m.id ? { ...x, text, edited: true } : x)));
      await qc.invalidateQueries({ queryKey: ["wa-messages", instanceId, chat.jid] });
      qc.invalidateQueries({ queryKey: ["wa-chats", instanceId] });
    } catch (err) {
      toast({ title: "Message not edited", description: apiError(err, "Edit failed"), variant: "destructive" });
    } finally {
      setSaving(false);
    }
  }

  async function send() {
    if (editing) return saveEdit(editing);
    const text = draft.trim();
    if (!text || !connected) return;
    const p: Pending = { tempId: crypto.randomUUID(), text, ts: new Date().toISOString() };
    setPending((prev) => [...prev, p]);
    setDraft("");
    inputRef.current?.focus();
    try {
      await sendWaText(instanceId, chat.jid, text);
      await qc.invalidateQueries({ queryKey: ["wa-messages", instanceId, chat.jid] });
      setPending((prev) => prev.filter((x) => x.tempId !== p.tempId));
      qc.invalidateQueries({ queryKey: ["wa-chats", instanceId] });
    } catch (err) {
      setPending((prev) => prev.map((x) => (x.tempId === p.tempId ? { ...x, failed: true } : x)));
      toast({ title: "Message not sent", description: apiError(err, "Send failed"), variant: "destructive" });
    }
  }

  function onKey(e: KeyboardEvent<HTMLTextAreaElement>) {
    if (e.key === "Escape" && editing) {
      e.preventDefault();
      cancelEdit();
      return;
    }
    if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
      e.preventDefault();
      void send();
    }
  }

  const sub = chat.isGroup ? "Group · click for members and admins" : fmtPhone(chat.phone) ?? "";

  // Rows: date separators between days, sender name on the first of a run in groups
  const rows: ReactNode[] = [];
  let prevDay = "";
  let prevSender: string | null = null;
  messages.forEach((m) => {
    const d = dayKey(m.ts);
    if (d !== prevDay) {
      rows.push(<DateChip key={`d-${d}`} label={dayLabel(m.ts)} />);
      prevDay = d;
      prevSender = null;
    }
    const who = m.fromMe ? "__me" : m.sender ?? "";
    rows.push(
      <Bubble
        key={m.id}
        instanceId={instanceId}
        message={m}
        showSender={chat.isGroup && !m.fromMe && who !== prevSender}
        onReceipts={m.fromMe && m.type !== "deleted" ? () => onReceipts(m) : undefined}
        onView={() => onView(m)}
      />
    );
    prevSender = who;
  });
  for (const p of pending) {
    rows.push(
      <div key={p.tempId} className="flex justify-end">
        <div className={cn("max-w-[75%] rounded-[10px] rounded-br-sm border px-2.5 pb-1 pt-1.5", p.failed ? "border-red-200 bg-red-50" : "border-green-200 bg-green-100")}>
          <div dir="auto" className="whitespace-pre-wrap break-words text-sm leading-relaxed">{p.text}</div>
          <div className="flex items-center justify-end gap-1 text-[11px] text-slate-600">
            {p.failed ? <span className="text-red-700">Not sent</span> : <>{fmtTime(p.ts)} <Ticks status="pending" /></>}
          </div>
        </div>
      </div>
    );
  }

  return (
    <>
      <div className="flex h-[60px] shrink-0 items-center gap-3 border-b bg-white px-3">
        <button type="button" onClick={onBack} className="-ml-1 flex h-11 w-11 shrink-0 items-center justify-center rounded-md text-xl text-slate-600 hover:bg-slate-100 md:hidden" aria-label="Back to chats">←</button>
        {chat.isGroup ? (
          <button type="button" onClick={onOpenInfo} className="flex min-w-0 flex-1 items-center gap-3 rounded-md text-left" title="Group info">
            <Avatar name={title} keyId={chat.jid} group size="sm" />
            <span className="min-w-0">
              <span dir="auto" className="block truncate text-[15px] font-semibold">{title}</span>
              <span className="block truncate text-xs text-slate-500">{sub}</span>
            </span>
          </button>
        ) : (
          <div className="flex min-w-0 flex-1 items-center gap-3">
            <Avatar name={title} keyId={chat.jid} size="sm" />
            <span className="min-w-0">
              <span dir="auto" className="block truncate text-[15px] font-semibold">{title}</span>
              <span className="block truncate text-xs text-slate-500">{sub}</span>
            </span>
          </div>
        )}
        {chat.isGroup && (
          <button type="button" onClick={onOpenInfo} aria-label="Group info" className="flex h-9 w-9 items-center justify-center rounded-full hover:bg-slate-100">
            <Info className="h-[18px] w-[18px] text-slate-600" />
          </button>
        )}
      </div>

      <div className="flex flex-1 flex-col-reverse overflow-y-auto px-4 py-3 lg:px-12">
        <div className="flex flex-col gap-1">
          {hasMore ? (
            <button
              type="button"
              onClick={loadOlder}
              disabled={loadingOlder}
              className="mx-auto mb-2 rounded-full border bg-white px-3 py-1 text-xs text-slate-600 hover:bg-slate-100"
            >
              {loadingOlder ? "Loading…" : "Load older messages"}
            </button>
          ) : (
            latest.data && (
              <div className="mx-auto mb-2 max-w-md rounded-lg border border-amber-200 bg-amber-50 px-3 py-1.5 text-center text-xs leading-relaxed text-amber-900">
                Botsab keeps messages from when WhatsApp Web was added. Older messages are only on the phone.
                <br />
                Reading chats here never sends read receipts (blue ticks).
              </div>
            )
          )}
          {latest.isLoading && <div className="flex justify-center p-6"><Loader2 className="h-5 w-5 animate-spin text-slate-400" /></div>}
          {rows}
        </div>
      </div>

      {editing && (
        <div className="flex shrink-0 items-center gap-2.5 border-t border-green-200 bg-green-50 px-4 py-2">
          <Pencil className="h-4 w-4 shrink-0 text-green-700" />
          <div className="min-w-0 flex-1">
            <div className="text-xs font-semibold text-green-700">Editing message</div>
            <div dir="auto" className="truncate text-[13px] text-slate-600">{editing.text}</div>
          </div>
          <button type="button" onClick={cancelEdit} aria-label="Cancel editing" className="flex h-8 w-8 items-center justify-center rounded-full hover:bg-green-100">
            <X className="h-3.5 w-3.5 text-slate-700" />
          </button>
        </div>
      )}
      <div className="flex shrink-0 items-end gap-2 border-t bg-white px-3 py-2.5">
        <textarea
          ref={inputRef}
          dir="auto"
          rows={1}
          aria-label="Type a message"
          placeholder={!connected ? "The number is not connected: sending is unavailable" : editing ? "Edit the message" : "Type a message"}
          disabled={!connected}
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          onKeyDown={onKey}
          className="max-h-32 min-h-[42px] flex-1 resize-none rounded-[21px] border bg-slate-50 px-4 py-2.5 text-sm leading-5 focus:outline-none focus:ring-2 focus:ring-primary disabled:opacity-60"
          style={{ height: Math.min(128, 42 + Math.max(0, draft.split("\n").length - 1) * 20) }}
        />
        <button
          type="button"
          onClick={() => void send()}
          disabled={!connected || !draft.trim() || saving}
          aria-label={editing ? "Save edit" : "Send"}
          title={editing ? "Save edit" : "Send"}
          className="flex h-11 w-11 shrink-0 items-center justify-center rounded-full bg-primary text-white transition-opacity hover:bg-green-700 disabled:opacity-40"
        >
          {saving ? <Loader2 className="h-[18px] w-[18px] animate-spin" /> : editing ? <Check className="h-5 w-5" /> : <SendHorizontal className="h-[18px] w-[18px]" />}
        </button>
      </div>
    </>
  );
}

function DateChip({ label }: { label: string }) {
  return <div className="mx-auto my-2 rounded-lg border bg-white px-2.5 py-0.5 text-xs text-slate-600">{label}</div>;
}

// ── One message ──────────────────────────────────────────────────────────────

function Bubble({
  instanceId, message: m, showSender, onReceipts, onView,
}: {
  instanceId: string;
  message: WaMessage;
  showSender: boolean;
  onReceipts?: () => void;
  onView: () => void;
}) {
  const senderLabel = m.senderName ?? fmtPhone(m.senderPhone) ?? "Unknown";
  const footer = (
    <span className={cn("flex items-center justify-end gap-1 text-[11px]", m.fromMe ? "text-lime-900/80" : "text-slate-500")}>
      {m.edited && <span>edited</span>}
      {fmtTime(m.ts)}
      {m.fromMe && m.type !== "deleted" && <Ticks status={m.status} />}
    </span>
  );
  const body = (
    <>
      {showSender && (
        <span className={cn("mb-0.5 block text-xs font-semibold", senderColor(m.sender ?? ""))}>
          {senderLabel}
          {m.senderName && m.senderPhone && <span className="ml-1.5 font-normal text-slate-400">{fmtPhone(m.senderPhone)}</span>}
        </span>
      )}
      <MessageBody instanceId={instanceId} message={m} onView={onView} />
      {footer}
    </>
  );
  const shell = cn(
    "max-w-[75%] rounded-[10px] border px-2.5 pb-1 pt-1.5 text-left",
    m.fromMe ? "rounded-br-sm border-green-200 bg-green-100" : "rounded-bl-sm border-slate-200 bg-white"
  );

  return (
    <div className={cn("flex", m.fromMe ? "justify-end" : "justify-start")}>
      {onReceipts ? (
        // The whole bubble opens "who received and read it"; media buttons inside stop the click
        <div
          role="button"
          tabIndex={0}
          title="Message info"
          onClick={onReceipts}
          onKeyDown={(e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); onReceipts(); } }}
          className={cn(shell, "cursor-pointer hover:brightness-[0.98] focus:outline-none focus:ring-2 focus:ring-primary")}
        >
          {body}
        </div>
      ) : (
        <div className={shell}>{body}</div>
      )}
    </div>
  );
}

function MessageBody({ instanceId, message: m, onView }: { instanceId: string; message: WaMessage; onView: () => void }) {
  const text = m.text ? <span dir="auto" className="block whitespace-pre-wrap break-words text-sm leading-relaxed"><WaText text={m.text} /></span> : null;
  const stop = (fn: () => void) => (e: { stopPropagation: () => void }) => { e.stopPropagation(); fn(); };

  switch (m.type) {
    case "deleted":
      return (
        <span className="flex items-center gap-1.5 text-sm italic text-slate-500">
          <Ban className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
          {m.fromMe ? "You deleted this message" : "This message was deleted"}
        </span>
      );
    case "image":
    case "video":
      return (
        <>
          <button
            type="button"
            onClick={stop(onView)}
            disabled={!m.hasFile}
            aria-label={m.type === "image" ? "Open image" : "Play video"}
            className="relative mb-1 mt-0.5 block overflow-hidden rounded-md bg-slate-200"
            style={thumbBox(m.media)}
          >
            {m.thumb ? (
              <img src={`data:image/jpeg;base64,${m.thumb}`} alt="" className="h-full w-full object-cover" />
            ) : (
              <span className="flex h-full w-full items-center justify-center text-slate-500">
                {m.type === "image" ? <ImageIcon className="h-7 w-7" /> : <Video className="h-7 w-7" />}
              </span>
            )}
            {m.type === "video" && (
              <span className="absolute inset-0 flex items-center justify-center">
                <span className="flex h-11 w-11 items-center justify-center rounded-full bg-black/50"><Play className="h-5 w-5 fill-white text-white" /></span>
              </span>
            )}
            {m.type === "video" && m.media?.seconds ? (
              <span className="absolute bottom-1 right-1.5 rounded bg-black/50 px-1 text-[11px] text-white">{fmtDuration(m.media.seconds)}</span>
            ) : null}
          </button>
          {text}
        </>
      );
    case "voice":
    case "audio":
      return <AudioPlayer instanceId={instanceId} message={m} />;
    case "document":
      return (
        <>
          <FileCard instanceId={instanceId} message={m} />
          {text}
        </>
      );
    case "sticker":
      return <StickerView instanceId={instanceId} message={m} />;
    case "location":
      return (
        <span className="flex items-start gap-1.5 text-sm">
          <MapPin className="mt-0.5 h-4 w-4 shrink-0 text-slate-500" />
          <span dir="auto" className="whitespace-pre-wrap break-words">{m.text ?? "Location"}</span>
        </span>
      );
    case "contact":
      return (
        <span className="flex items-center gap-1.5 text-sm">
          <UserRound className="h-4 w-4 shrink-0 text-slate-500" />
          <span dir="auto">{m.text ?? "Contact"}</span>
        </span>
      );
    case "poll":
      return (
        <>
          <span className="mb-0.5 flex items-center gap-1 text-xs font-medium text-slate-500"><BarChart3 className="h-3.5 w-3.5" /> Poll</span>
          {text}
        </>
      );
    case "other":
      return text ?? <span className="block text-sm italic text-slate-500">This message type can only be viewed on the phone</span>;
    default:
      return text;
  }
}

function thumbBox(media: WaMedia | null): { width: number; height: number } {
  const w = media?.width ?? 4;
  const h = media?.height ?? 3;
  const ratio = Math.min(1.6, Math.max(0.6, h / w));
  return { width: 240, height: Math.round(240 * ratio) };
}

function useMedia(instanceId: string, messageId: string) {
  const [url, setUrl] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  async function load(): Promise<string | null> {
    if (url) return url;
    setLoading(true);
    setError(null);
    try {
      const u = await mediaUrl(instanceId, messageId);
      setUrl(u);
      return u;
    } catch (err) {
      setError(await mediaError(err));
      return null;
    } finally {
      setLoading(false);
    }
  }
  return { url, error, loading, load };
}

function AudioPlayer({ instanceId, message: m }: { instanceId: string; message: WaMessage }) {
  const media = useMedia(instanceId, m.id);
  const audioRef = useRef<HTMLAudioElement>(null);
  const [playing, setPlaying] = useState(false);
  const [progress, setProgress] = useState(0);

  async function toggle(e: { stopPropagation: () => void }) {
    e.stopPropagation();
    if (playing) {
      audioRef.current?.pause();
      return;
    }
    const u = await media.load();
    if (!u || !audioRef.current) return;
    if (audioRef.current.src !== u) audioRef.current.src = u;
    audioRef.current.play().catch(() => setPlaying(false));
  }

  return (
    <span className="flex w-[250px] max-w-full flex-col gap-1 py-0.5">
      <span className="flex items-center gap-2.5">
        <button
          type="button"
          onClick={toggle}
          disabled={!m.hasFile}
          aria-label={playing ? "Pause" : m.type === "voice" ? "Play voice message" : "Play audio"}
          className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full bg-primary text-white disabled:opacity-40"
        >
          {media.loading ? <Loader2 className="h-4 w-4 animate-spin" /> : playing ? <Pause className="h-4 w-4 fill-white" /> : <Play className="h-4 w-4 fill-white" />}
        </button>
        <span className="h-1 flex-1 rounded bg-slate-300">
          <span className="block h-1 rounded bg-primary" style={{ width: `${progress}%` }} />
        </span>
        <span className="flex items-center gap-1 text-xs text-slate-600">
          {m.type === "voice" ? <Mic className="h-3.5 w-3.5" /> : null}
          {fmtDuration(m.media?.seconds)}
        </span>
      </span>
      {media.error && <span className="text-xs text-red-700">{media.error}</span>}
      <audio
        ref={audioRef}
        preload="none"
        onPlay={() => setPlaying(true)}
        onPause={() => setPlaying(false)}
        onEnded={() => { setPlaying(false); setProgress(0); }}
        onTimeUpdate={(e) => {
          const a = e.currentTarget;
          if (a.duration) setProgress((a.currentTime / a.duration) * 100);
        }}
      />
    </span>
  );
}

async function saveFile(instanceId: string, m: WaMessage, setError: (e: string | null) => void, setBusy: (b: boolean) => void) {
  setBusy(true);
  setError(null);
  try {
    const url = await mediaUrl(instanceId, m.id);
    const a = document.createElement("a");
    a.href = url;
    a.download = m.media?.fileName ?? `${m.type}-${m.waId}`;
    document.body.appendChild(a);
    a.click();
    a.remove();
  } catch (err) {
    setError(await mediaError(err));
  } finally {
    setBusy(false);
  }
}

function FileCard({ instanceId, message: m }: { instanceId: string; message: WaMessage }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const details = [fmtSize(m.media?.size), m.media?.mimetype?.split("/")[1]?.split(";")[0]?.toUpperCase()].filter(Boolean).join(" · ");
  return (
    <span className="mb-1 mt-0.5 block w-[260px] max-w-full">
      <span className="flex items-center gap-2.5 rounded-md bg-slate-100/80 p-2.5">
        <FileText className="h-6 w-6 shrink-0 text-slate-600" />
        <span className="min-w-0 flex-1">
          <span dir="auto" className="block truncate text-sm">{m.media?.fileName ?? "File"}</span>
          {details && <span className="block text-[11px] text-slate-500">{details}</span>}
        </span>
        <button
          type="button"
          onClick={(e) => { e.stopPropagation(); void saveFile(instanceId, m, setError, setBusy); }}
          disabled={!m.hasFile || busy}
          aria-label="Download file"
          className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full border bg-white hover:bg-slate-50 disabled:opacity-40"
        >
          {busy ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Download className="h-3.5 w-3.5" />}
        </button>
      </span>
      {error && <span className="mt-1 block text-xs text-red-700">{error}</span>}
    </span>
  );
}

function StickerView({ instanceId, message: m }: { instanceId: string; message: WaMessage }) {
  const media = useMedia(instanceId, m.id);
  useEffect(() => {
    if (m.hasFile) void media.load();
  }, [m.id]); // eslint-disable-line react-hooks/exhaustive-deps
  if (media.url) return <img src={media.url} alt="Sticker" className="h-28 w-28 object-contain" />;
  return (
    <span className="flex h-16 w-28 items-center justify-center gap-1.5 text-xs text-slate-500">
      <Sticker className="h-4 w-4" /> {media.error ? "Sticker unavailable" : "Sticker"}
    </span>
  );
}

// ── Image / video viewer ─────────────────────────────────────────────────────

function MediaViewer({ instanceId, message: m, chatName, onClose }: { instanceId: string; message: WaMessage; chatName: string; onClose: () => void }) {
  const media = useMedia(instanceId, m.id);
  const [busy, setBusy] = useState(false);
  const [dlError, setDlError] = useState<string | null>(null);
  useEffect(() => {
    void media.load();
    const onEsc = (e: globalThis.KeyboardEvent) => { if (e.key === "Escape") onClose(); };
    window.addEventListener("keydown", onEsc);
    return () => window.removeEventListener("keydown", onEsc);
  }, [m.id]); // eslint-disable-line react-hooks/exhaustive-deps

  const who = m.fromMe ? "You" : m.senderName ?? chatName;
  return (
    <div role="dialog" aria-modal="true" aria-label={m.type === "image" ? "Image" : "Video"} className="fixed inset-0 z-50 flex flex-col bg-slate-900/90" onClick={onClose}>
      <div className="flex items-center justify-between gap-3 px-5 py-3 text-sm text-white" onClick={(e) => e.stopPropagation()}>
        <span dir="auto" className="truncate">{who} · {fmtStamp(m.ts)}</span>
        <span className="flex items-center gap-2">
          <button
            type="button"
            onClick={() => void saveFile(instanceId, m, setDlError, setBusy)}
            disabled={busy}
            className="flex items-center gap-1.5 rounded-md border border-white/40 px-3 py-1.5 text-[13px] hover:bg-white/10"
          >
            <Download className="h-4 w-4" /> Download
          </button>
          <button type="button" onClick={onClose} aria-label="Close" className="flex h-9 w-9 items-center justify-center rounded-full bg-white/15 hover:bg-white/25">
            <X className="h-4 w-4" />
          </button>
        </span>
      </div>
      <div className="flex min-h-0 flex-1 items-center justify-center p-4" onClick={onClose}>
        {media.url ? (
          m.type === "video" ? (
            <video src={media.url} controls autoPlay className="max-h-full max-w-full rounded" onClick={(e) => e.stopPropagation()} />
          ) : (
            <img src={media.url} alt={m.text ?? "Image"} className="max-h-full max-w-full rounded object-contain" onClick={(e) => e.stopPropagation()} />
          )
        ) : media.error || dlError ? (
          <div className="max-w-md rounded-lg bg-white/10 p-4 text-center text-sm text-white">{media.error ?? dlError}</div>
        ) : (
          <Loader2 className="h-8 w-8 animate-spin text-white/70" />
        )}
      </div>
      {m.text && (
        <div dir="auto" className="px-6 pb-5 text-center text-sm text-white" onClick={(e) => e.stopPropagation()}>{m.text}</div>
      )}
    </div>
  );
}

// ── Group info ───────────────────────────────────────────────────────────────

function GroupInfoPanel({ instanceId, chat, onClose }: { instanceId: string; chat: WaChat; onClose: () => void }) {
  const info = useQuery({
    queryKey: ["wa-group-info", instanceId, chat.jid],
    queryFn: () => getWaGroupInfo(instanceId, chat.jid).then((r) => r.data),
    refetchInterval: 60_000,
  });
  const title = info.data?.subject ?? chatTitle(chat);
  return (
    <aside aria-label="Group info" className="absolute inset-y-0 right-0 z-10 flex w-[340px] max-w-full flex-col border-l bg-white shadow-[-8px_0_24px_rgba(15,23,42,0.08)]">
      <div className="flex h-[60px] shrink-0 items-center gap-2 border-b pl-4 pr-2">
        <span className="flex-1 text-[15px] font-semibold">Group info</span>
        <button type="button" onClick={onClose} aria-label="Close group info" className="flex h-9 w-9 items-center justify-center rounded-full hover:bg-slate-100">
          <X className="h-4 w-4 text-slate-700" />
        </button>
      </div>
      <div className="flex flex-col items-center gap-1.5 border-b border-slate-100 px-4 pb-3 pt-5">
        <Avatar name={title} keyId={chat.jid} group size="lg" />
        <span dir="auto" className="text-center text-[17px] font-semibold">{title}</span>
        {info.data && (
          <span className="text-[13px] text-slate-500">
            Group · {info.data.count} members · {info.data.adminCount} {info.data.adminCount === 1 ? "admin" : "admins"}
          </span>
        )}
        {info.data?.description && (
          <span dir="auto" className="mt-1 line-clamp-3 whitespace-pre-wrap text-center text-xs text-slate-500">{info.data.description}</span>
        )}
      </div>
      {info.data && <div className="px-4 pb-1 pt-2.5 text-xs font-semibold tracking-wide text-slate-600">{info.data.count} MEMBERS</div>}
      <div className="flex-1 overflow-y-auto px-4 pb-3">
        {info.isLoading && <div className="flex justify-center p-6"><Loader2 className="h-5 w-5 animate-spin text-slate-400" /></div>}
        {info.error && <div className="p-4 text-center text-sm text-muted-foreground">{apiError(info.error, "Could not load the group's members")}</div>}
        {info.data?.members.map((p) => {
          const name = p.isMe ? "You" : p.name ?? fmtPhone(p.phone) ?? p.jid.split("@")[0];
          return (
            <div key={p.jid} className="flex items-center gap-2.5 border-b border-slate-100 py-2">
              <Avatar name={name} keyId={p.jid} size="sm" />
              <span className="min-w-0 flex-1">
                <span dir="auto" className="block truncate text-sm font-medium">{name}</span>
                <span className="block text-xs tabular-nums text-slate-500">{fmtPhone(p.phone) ?? (p.isMe ? "" : "Phone number hidden")}</span>
              </span>
              {p.admin && (
                <span className="whitespace-nowrap rounded-md border border-green-200 bg-green-50 px-1.5 py-0.5 text-[11px] font-semibold text-green-800">
                  {p.admin === "superadmin" ? "Group owner" : "Group admin"}
                </span>
              )}
            </div>
          );
        })}
      </div>
    </aside>
  );
}

// ── Who received and read our group message ──────────────────────────────────

function MessageInfoDialog({
  instanceId, message: m, chatName, editBlock, onEdit, deleteBlock, onDelete, onClose,
}: {
  instanceId: string;
  message: WaMessage;
  chatName: string;
  editBlock: string | null;
  onEdit: () => void;
  deleteBlock: string | null;
  onDelete: () => void;
  onClose: () => void;
}) {
  const q = useQuery({
    queryKey: ["wa-receipts", instanceId, m.id],
    queryFn: () => getWaReceipts(instanceId, m.id).then((r) => r.data),
    refetchInterval: 5_000,
  });
  const list = q.data?.recipients ?? [];
  const read = list.filter((r) => r.read).sort((a, b) => ((a.readAt ?? "") < (b.readAt ?? "") ? -1 : 1));
  const delivered = list.filter((r) => !r.read && r.delivered);
  const pending = list.filter((r) => !r.read && !r.delivered);
  const preview = m.text ?? (m.type === "text" ? "" : `[${m.type === "document" ? m.media?.fileName ?? "File" : m.type}]`);

  const section = (title: string, icon: ReactNode, people: WaRecipient[], time: (r: WaRecipient) => string | null) =>
    people.length > 0 && (
      <div className="pt-3.5">
        <div className="mb-1 flex items-center gap-2 text-xs font-semibold tracking-wide text-slate-600">
          {icon} {title} ({people.length})
        </div>
        {people.map((r) => {
          const name = r.name ?? fmtPhone(r.phone) ?? r.jid.split("@")[0];
          return (
            <div key={r.jid} className="flex items-center gap-2.5 border-b border-slate-100 py-1.5">
              <Avatar name={name} keyId={r.jid} size="sm" />
              <span className="min-w-0 flex-1">
                <span dir="auto" className="block truncate text-sm font-medium">{name}</span>
                {r.name && r.phone && <span className="block text-xs tabular-nums text-slate-500">{fmtPhone(r.phone)}</span>}
              </span>
              <span className="text-right text-xs tabular-nums text-slate-600">{time(r) ?? "—"}</span>
            </div>
          );
        })}
      </div>
    );

  return (
    <Dialog open onOpenChange={(o) => { if (!o) onClose(); }}>
      <DialogContent className="flex max-h-[88vh] max-w-[460px] flex-col">
        <DialogHeader>
          <div className="flex flex-wrap items-start gap-2 pr-7">
            <div className="min-w-0 flex-1">
              <DialogTitle>Message info</DialogTitle>
              <p dir="auto" className="mt-1 text-[13px] text-muted-foreground">{chatName} · sent {fmtStamp(m.ts)}</p>
            </div>
            <ActionButton label="Edit" icon={<Pencil className="h-3.5 w-3.5" />} tone="green" block={editBlock} onClick={onEdit} />
            <ActionButton label="Delete" icon={<Trash2 className="h-3.5 w-3.5" />} tone="red" block={deleteBlock} onClick={onDelete} />
          </div>
        </DialogHeader>
        <div className="flex justify-end rounded-lg bg-slate-50 p-2.5">
          <div dir="auto" className="max-w-[90%] whitespace-pre-wrap break-words rounded-[10px] rounded-br-sm border border-green-200 bg-green-100 px-2.5 py-1.5 text-sm">
            <WaText text={preview} />
          </div>
        </div>
        {q.data && (
          <div className="flex flex-wrap gap-3.5 text-xs text-slate-700">
            <span><b className="text-blue-700">{read.length}</b> read</span>
            <span><b>{delivered.length}</b> delivered, not read</span>
            <span><b>{pending.length}</b> not delivered yet</span>
          </div>
        )}
        <div className="-mx-1 overflow-y-auto px-1">
          {q.isLoading && <div className="flex justify-center p-6"><Loader2 className="h-5 w-5 animate-spin text-slate-400" /></div>}
          {q.data && m.isGroup && !q.data.membersKnown && (
            <p className="pt-3 text-xs text-amber-800">The group's member list is available while the number is connected; showing receipts received so far.</p>
          )}
          {section(m.isGroup ? "READ BY" : "READ", <CheckCheck className="h-4 w-4 text-blue-600" />, read, (r) => fmtStamp(r.readAt))}
          {section(m.isGroup ? "DELIVERED TO" : "DELIVERED", <CheckCheck className="h-4 w-4 text-slate-500" />, delivered, (r) => fmtStamp(r.deliveredAt))}
          {section("NOT DELIVERED YET", <Check className="h-4 w-4 text-slate-500" />, pending, () => null)}
          {q.data && (
            <p className="pt-3 text-[11px] text-slate-500">
              {m.isGroup ? "People who turned off read receipts" : "If this person turned off read receipts, the message"} show{m.isGroup ? "" : "s"} as delivered even after reading, as on the phone.
            </p>
          )}
        </div>
      </DialogContent>
    </Dialog>
  );
}

/**
 * A dialog action. When blocked it is grey, and the reason shows on mouse hover only (a dialog focuses its
 * first button when it opens, so a focus-triggered tooltip would pop up at once). Screen readers get the
 * reason through aria-describedby.
 */
function ActionButton({ label, icon, tone, block, onClick, full = false }: {
  label: string;
  icon?: ReactNode;
  tone: "green" | "red";
  block: string | null;
  onClick: () => void;
  full?: boolean;
}) {
  const id = `why-${label.toLowerCase().replace(/\W+/g, "-")}`;
  const size = full ? "h-11 w-full justify-center text-sm" : "h-9 px-3 text-[13px]";
  if (block) {
    return (
      <span className={cn("group relative", full ? "flex w-full" : "inline-flex")}>
        <button
          type="button"
          aria-disabled="true"
          aria-describedby={id}
          onClick={(e) => e.preventDefault()}
          className={cn("flex cursor-not-allowed items-center gap-1.5 rounded-md border bg-slate-100 font-semibold text-slate-400", size)}
        >
          {icon} {label}
        </button>
        <span
          id={id}
          role="tooltip"
          className={cn(
            "pointer-events-none absolute z-10 hidden rounded-md bg-slate-900 px-2.5 py-2 text-left text-xs font-normal leading-snug text-white group-hover:block",
            full ? "bottom-[calc(100%+6px)] left-0 w-full" : "right-0 top-[calc(100%+6px)] w-60"
          )}
        >
          {block}
        </span>
      </span>
    );
  }
  return (
    <button
      type="button"
      onClick={onClick}
      className={cn(
        "flex items-center gap-1.5 rounded-md border font-semibold",
        size,
        tone === "green"
          ? "border-green-200 bg-green-50 text-green-700 hover:bg-green-100"
          : full
            ? "border-red-200 bg-white text-red-700 hover:bg-red-50"
            : "border-red-200 bg-red-50 text-red-700 hover:bg-red-100"
      )}
    >
      {icon} {label}
    </button>
  );
}

// ── Delete for me / for everyone ─────────────────────────────────────────────

function DeleteMessageDialog({ instanceId, message: m, chatName, onDeleted, onClose }: {
  instanceId: string;
  message: WaMessage;
  chatName: string;
  onDeleted: (scope: "me" | "everyone") => void;
  onClose: () => void;
}) {
  const [busy, setBusy] = useState<"me" | "everyone" | null>(null);
  const everyoneBlock = everyoneBlockReason(m);
  const preview = m.text ?? `[${m.type === "document" ? m.media?.fileName ?? "File" : m.type}]`;
  const who = chatName || "the other side";

  async function run(scope: "me" | "everyone") {
    setBusy(scope);
    try {
      const { data } = await deleteWaMessage(instanceId, m.id, scope);
      onDeleted(scope);
      onClose();
      if (scope === "everyone") toast({ title: "Deleted for everyone", description: "Chat Logs keeps the original text, marked as deleted." });
      else if (data.phoneSynced === false) {
        toast({ title: "Deleted here only", description: "WhatsApp did not confirm the deletion on the phone, so the message may still be there." });
      } else toast({ title: "Deleted for you", description: `Removed here and on the phone. ${who} still sees it.` });
    } catch (err) {
      setBusy(null);
      toast({ title: "Message not deleted", description: apiError(err, "Delete failed"), variant: "destructive" });
    }
  }

  return (
    <Dialog open onOpenChange={(o) => { if (!o && !busy) onClose(); }}>
      <DialogContent className="max-w-[400px]">
        <DialogHeader>
          <DialogTitle>Delete message?</DialogTitle>
        </DialogHeader>
        <div className="flex justify-end rounded-lg bg-slate-50 p-2.5">
          <div dir="auto" className="max-w-[90%] whitespace-pre-wrap break-words rounded-[10px] rounded-br-sm border border-green-200 bg-green-100 px-2.5 py-1.5 text-sm">
            <WaText text={preview} />
          </div>
        </div>
        <div className="mt-1 flex flex-col gap-2">
          <ActionButton
            full
            tone="red"
            label={busy === "everyone" ? "Deleting…" : "Delete for everyone"}
            icon={busy === "everyone" ? <Loader2 className="h-4 w-4 animate-spin" /> : <Trash2 className="h-4 w-4" />}
            block={everyoneBlock}
            onClick={() => { if (!busy) void run("everyone"); }}
          />
          <p className="px-1 text-xs leading-snug text-slate-500">
            {everyoneBlock
              ? "Not available for this message: hover the button for the reason."
              : `Removed for ${who} too. Everyone sees "This message was deleted" in its place.`}
          </p>
          <ActionButton
            full
            tone="red"
            label={busy === "me" ? "Deleting…" : "Delete for me"}
            icon={busy === "me" ? <Loader2 className="h-4 w-4 animate-spin" /> : undefined}
            block={null}
            onClick={() => { if (!busy) void run("me"); }}
          />
          <p className="px-1 text-xs leading-snug text-slate-500">Removed from this number only: here and on the phone. {who} still sees it.</p>
          <button
            type="button"
            disabled={!!busy}
            onClick={onClose}
            className="h-11 w-full rounded-md border bg-white text-sm font-semibold hover:bg-slate-50 disabled:opacity-50"
          >
            Cancel
          </button>
        </div>
      </DialogContent>
    </Dialog>
  );
}

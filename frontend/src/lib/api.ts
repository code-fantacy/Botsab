import axios from "axios";

export const api = axios.create({ baseURL: "/" });

api.interceptors.request.use((config) => {
  const key = localStorage.getItem("apiKey");
  if (key) config.headers["x-api-key"] = key;
  // Lets Chat Logs show which page sent a message ("Instances page")
  config.headers["x-botsab-source"] = `ui:${window.location.pathname}`;
  return config;
});

api.interceptors.response.use(
  (r) => r,
  (err) => {
    if (err.response?.status === 401) {
      localStorage.removeItem("apiKey");
      localStorage.removeItem("userId");
      window.location.href = "/login";
    }
    return Promise.reject(err);
  }
);

// Auth
export const register = (email: string, password: string, plan = "starter", phone?: string) =>
  api.post<{ userId: string; apiKey: string; role: string; status: string }>("/auth/register", { email, password, plan, phone });

export const login = (email: string, password: string) =>
  api.post<{ userId: string; role: string; apiKey: string }>("/auth/login", { email, password });

export const getMe = () =>
  api.get<{ userId: string; email: string; phone: string | null; role: string; instanceLimit: number; status: string; plan: string }>("/auth/me");

export const logout = () => api.post("/auth/logout");

// Keys
export type ApiKey = { id: string; label: string; lastUsedAt: string | null; createdAt: string };
export const listKeys = () => api.get<ApiKey[]>("/keys");
export const createKey = (label: string) => api.post<{ id: string; key: string; label: string }>("/keys", { label });
export const revokeKey = (keyId: string) => api.delete(`/keys/${keyId}`);

// Instances
export type Instance = {
  id: string;
  slug: string;
  phoneNumber: string | null;
  status: "disconnected" | "qr_pending" | "connected";
  proxyUrl: string | null;
  createdAt: string;
  phoneWatch?: PhoneWatch | null;
};
export type PhoneAlertSettings = {
  enabled: boolean;
  phones: string[];
  offlineEnabled: boolean;
  offlineHours: number;
  dailyEnabled: boolean;
  dailyTime: string;
  backEnabled: boolean;
};
export type PhoneWatch = {
  lastSeenAt: string | null;
  offlineSince: string | null;
  offline: boolean;
  checking: boolean;
  lastAlert: { at: string; kind: "offline" | "reminder" | "back" | "test"; to: string[] } | null;
  settings: PhoneAlertSettings;
  timezone: string;
};
export const savePhoneAlert = (id: string, s: Omit<PhoneAlertSettings, "phones"> & { phones: string }) =>
  api.put<PhoneWatch>(`/instances/${id}/phone-alert`, s);
export const testPhoneAlert = (id: string, phones: string) =>
  api.post<{ sent: string[]; failed: { phone: string; error: string }[] }>(`/instances/${id}/phone-alert/test`, { phones });
export const listInstances = () => api.get<Instance[]>("/instances");
export const createInstance = (slug: string) => api.post<Instance>("/instances", { slug });
export const deleteInstance = (id: string) => api.delete(`/instances/${id}`);
export const setInstanceProxy = (id: string, url: string | null) =>
  api.patch<{ proxyUrl: string | null }>(`/instances/${id}/proxy`, { url });
export const testInstanceProxy = (id: string, url?: string) =>
  api.post<{ success: boolean; ip?: string; proxy?: string; error?: string }>(`/instances/${id}/proxy/test`, { url });

// Connection
export const connectInstance = (id: string) =>
  api.post<{ status: string }>(`/instances/${id}/connect`);
export const disconnectInstance = (id: string) =>
  api.post<{ status: string }>(`/instances/${id}/disconnect`);
export const logoutInstance = (id: string) =>
  api.post<{ status: string }>(`/instances/${id}/logout`);
export const getQr = (id: string) =>
  api.get<{ qr: string; qrString: string; expiresIn: number }>(`/instances/${id}/qr`);

// Webhooks (several per instance, each with its own events, secret and filters)
export type WebhookFilters = {
  chatTypes: "all" | "groups" | "direct";
  groups: string[];
  senders: string[];
  mentionsOnly: boolean;
};
export type Webhook = {
  id: string;
  name: string;
  url: string;
  events: string[];
  filters: WebhookFilters;
  enabled: boolean;
  hasSecret: boolean;
  createdAt: string;
  updatedAt: string;
};
export type WebhookInput = Partial<Pick<Webhook, "name" | "url" | "events" | "filters" | "enabled">> & { secret?: string };
export type WebhookLog = {
  id: string;
  webhook_id: string | null;
  event: string;
  url: string;
  status_code: number | null;
  duration_ms: number | null;
  error: string | null;
  created_at: string;
};
export type WebhookTestResult = { success: boolean; statusCode: number | null; durationMs: number; error?: string };

export const listWebhooks = (id: string) => api.get<Webhook[]>(`/instances/${id}/webhooks`);
export const createWebhook = (id: string, data: WebhookInput) => api.post<Webhook>(`/instances/${id}/webhooks`, data);
export const updateWebhook = (id: string, webhookId: string, data: WebhookInput) =>
  api.patch<Webhook>(`/instances/${id}/webhooks/${webhookId}`, data);
export const deleteWebhook = (id: string, webhookId: string) => api.delete(`/instances/${id}/webhooks/${webhookId}`);
export const testWebhook = (id: string, webhookId: string) =>
  api.post<WebhookTestResult>(`/instances/${id}/webhooks/${webhookId}/test`);
export const deleteWebhookSecret = (id: string, webhookId: string) =>
  api.delete(`/instances/${id}/webhooks/${webhookId}/secret`);
export const getWebhookLogs = (id: string) => api.get<WebhookLog[]>(`/instances/${id}/webhooks/logs`);

// Messages
export const sendMessage = (id: string, to: string, text: string) =>
  api.post(`/instances/${id}/messages/send`, { to, type: "text", text });

// Chat Logs
export type ChatLogStatus = "failed" | "sent" | "delivered" | "read";
export type ChatLog = {
  id: string;
  sentAt: string;
  instanceId: string;
  source: "api" | "ui" | "campaign" | "mcp" | "other";
  sourceDetail: string | null;
  toJid: string;
  toName: string | null;
  toPhone: string | null;
  isGroup: boolean;
  groupSize: number | null;
  type: string;
  content: string | null;
  mediaName: string | null;
  status: ChatLogStatus;
  error: string | null;
  deliveredAt: string | null;
  readAt: string | null;
  deliveredCount: number;
  readCount: number;
  waMessageId: string | null;
  /** Deleted for everyone: when, and from where ("wa-web" page or "phone"). The text is kept. */
  deletedAt: string | null;
  deletedVia: "wa-web" | "phone" | null;
};
export type ChatLogFilters = {
  dateFrom?: string;
  dateTo?: string;
  timeFrom?: string;
  timeTo?: string;
  to?: string;
  type?: string;
  source?: string;
  content?: string;
  sent?: string;
  receipt?: string;
};
export type ChatLogQuery = ChatLogFilters & { sort: string; dir: "asc" | "desc"; page: number; pageSize: number; tz: string };
export type ChatLogStats = { all: number; sent: number; failed: number; read: number };
export type ChatLogRecipient = { jid: string; name: string | null; phone: string | null; deliveredAt: string | null; readAt: string | null };

// Drop empty filters: the API rejects empty strings for dates and times
const chatLogParams = (q: Partial<ChatLogQuery>) =>
  Object.fromEntries(Object.entries(q).filter(([, v]) => v !== undefined && v !== ""));

export const listChatLogs = (q: ChatLogQuery) =>
  api.get<{ items: ChatLog[]; total: number; page: number; pageSize: number; stats: ChatLogStats }>("/chat-logs", {
    params: chatLogParams(q),
  });
export const getChatLog = (id: string) =>
  api.get<{ log: ChatLog; recipients: ChatLogRecipient[]; membersKnown: boolean }>(`/chat-logs/${id}`);
export const exportChatLogs = (q: Omit<ChatLogQuery, "page" | "pageSize">) =>
  api.get<Blob>("/chat-logs/export.csv", { params: chatLogParams(q), responseType: "blob" });

// WhatsApp Web
export type WaInstance = { id: string; slug: string; phoneNumber: string | null; status: "disconnected" | "qr_pending" | "connected" };
export type WaStatus = "pending" | "sent" | "delivered" | "read";
export type WaChat = {
  jid: string;
  isGroup: boolean;
  name: string | null;
  phone: string | null;
  unread: number;
  lastAt: string | null;
  last: { fromMe: boolean; type: string; preview: string; status: WaStatus | null; sender: string | null } | null;
};
export type WaMedia = { mimetype: string | null; fileName: string | null; size: number | null; seconds?: number; width?: number; height?: number };
export type WaMessage = {
  id: string;
  waId: string;
  fromMe: boolean;
  sender: string | null;
  senderName: string | null;
  senderPhone: string | null;
  ts: string;
  type: string;
  text: string | null;
  media: WaMedia | null;
  thumb: string | null;
  hasFile: boolean;
  status: WaStatus | null;
  edited: boolean;
  isGroup: boolean;
};
export type WaMember = { jid: string; name: string | null; phone: string | null; admin: "admin" | "superadmin" | null; isMe: boolean };
export type WaGroupInfo = { subject: string | null; description: string | null; count: number; adminCount: number; members: WaMember[] };
export type WaRecipient = {
  jid: string; name: string | null; phone: string | null; deliveredAt: string | null; readAt: string | null; delivered: boolean; read: boolean;
};

const waChat = (instanceId: string, jid: string) => `/wa-web/${encodeURIComponent(instanceId)}/chats/${encodeURIComponent(jid)}`;
export const listWaInstances = () => api.get<WaInstance[]>("/wa-web/instances");
export const listWaChats = (instanceId: string, q?: string) =>
  api.get<WaChat[]>(`/wa-web/${encodeURIComponent(instanceId)}/chats`, { params: q ? { q } : {} });
export const listWaMessages = (instanceId: string, jid: string, before?: string) =>
  api.get<{ messages: WaMessage[]; hasMore: boolean }>(`${waChat(instanceId, jid)}/messages`, { params: before ? { before } : {} });
export const markWaChatSeen = (instanceId: string, jid: string) => api.post(`${waChat(instanceId, jid)}/seen`);
export const sendWaText = (instanceId: string, jid: string, text: string) =>
  api.post<{ message: WaMessage | null }>(`${waChat(instanceId, jid)}/send`, { text });
export const getWaGroupInfo = (instanceId: string, jid: string) => api.get<WaGroupInfo>(`${waChat(instanceId, jid)}/info`);
export const getWaReceipts = (instanceId: string, messageId: string) =>
  api.get<{ membersKnown: boolean; recipients: WaRecipient[] }>(`/wa-web/${encodeURIComponent(instanceId)}/messages/${messageId}/receipts`);
export const editWaMessage = (instanceId: string, messageId: string, text: string) =>
  api.post<{ ok: boolean }>(`/wa-web/${encodeURIComponent(instanceId)}/messages/${messageId}/edit`, { text });
export const deleteWaMessage = (instanceId: string, messageId: string, scope: "everyone" | "me") =>
  api.post<{ ok: boolean; phoneSynced?: boolean }>(`/wa-web/${encodeURIComponent(instanceId)}/messages/${messageId}/delete`, { scope });
export const getWaMedia = (instanceId: string, messageId: string) =>
  api.get<Blob>(`/wa-web/${encodeURIComponent(instanceId)}/messages/${messageId}/media`, { responseType: "blob" });

// Admin
export type AdminUser = {
  id: string;
  email: string;
  phone: string | null;
  role: string;
  instanceLimit: number;
  instanceCount: number;
  createdAt: string;
  status: string;
  plan: string;
};
export const listAdminUsers = () => api.get<AdminUser[]>("/admin/users");
export const updateAdminUser = (userId: string, data: { instanceLimit?: number; role?: string }) =>
  api.patch<{ id: string; email: string; role: string; instanceLimit: number }>(`/admin/users/${userId}`, data);
export const approvePendingUser = (userId: string) =>
  api.post<{ id: string; email: string; instanceLimit: number; status: string; plan: string }>(`/admin/users/${userId}/approve`);

// Media upload
export const uploadMedia = (file: File) => {
  const form = new FormData();
  form.append("file", file);
  return api.post<{ fileId: string; mimeType: string }>("/media/upload", form, {
    headers: { "Content-Type": "multipart/form-data" },
  });
};

// Groups
export type Group = {
  id: string;
  name: string | null | undefined;
  description: string | null;
  participantCount: number;
  createdAt: string | null;
  announce: boolean;
  isAdmin?: boolean;
};
export const listGroups = (instanceId: string) =>
  api.get<Group[]>(`/instances/${instanceId}/groups`);

// Phone contacts (synced from the WhatsApp account's address book)
export type PhoneContact = {
  jid: string;
  phone_number: string;
  name: string | null;
  notify: string | null;
};
export const listPhoneContacts = (instanceId: string, q?: string) =>
  api.get<PhoneContact[]>(`/instances/${instanceId}/phone-contacts`, { params: q ? { q } : {} });

// Contact Lists
export type ContactListMember = {
  id: string;
  phone_number: string;
  label: string | null;
  created_at: string;
};
export type ContactList = {
  id: string;
  name: string;
  description: string | null;
  memberCount: number;
  created_at: string;
};
export type ContactListDetail = ContactList & { members: ContactListMember[] };

export const listContactLists = () => api.get<ContactList[]>("/contact-lists");
export const createContactList = (name: string, description?: string) =>
  api.post<ContactList>("/contact-lists", { name, description });
export const getContactList = (listId: string) =>
  api.get<ContactListDetail>(`/contact-lists/${listId}`);
export const updateContactList = (listId: string, data: { name?: string; description?: string | null }) =>
  api.put<ContactList>(`/contact-lists/${listId}`, data);
export const deleteContactList = (listId: string) => api.delete(`/contact-lists/${listId}`);
export const addContactListMembers = (
  listId: string,
  members: { phone_number: string; label?: string }[]
) => api.post<{ added: number; skipped: number }>(`/contact-lists/${listId}/members`, { members });
export const deleteContactListMember = (listId: string, memberId: string) =>
  api.delete(`/contact-lists/${listId}/members/${memberId}`);

// Group Lists
export type GroupListMember = {
  id: string;
  group_jid: string;
  label: string | null;
  created_at: string;
};
export type GroupList = {
  id: string;
  name: string;
  description: string | null;
  memberCount: number;
  created_at: string;
};
export type GroupListDetail = GroupList & { members: GroupListMember[] };

export const listGroupLists = () => api.get<GroupList[]>("/group-lists");
export const createGroupList = (name: string, description?: string) =>
  api.post<GroupList>("/group-lists", { name, description });
export const getGroupList = (listId: string) => api.get<GroupListDetail>(`/group-lists/${listId}`);
export const updateGroupList = (listId: string, data: { name?: string; description?: string | null }) =>
  api.put<GroupList>(`/group-lists/${listId}`, data);
export const deleteGroupList = (listId: string) => api.delete(`/group-lists/${listId}`);
export const addGroupListMembers = (
  listId: string,
  members: { group_jid: string; label?: string | null }[]
) => api.post<{ added: number; skipped: number }>(`/group-lists/${listId}/members`, { members });
export const deleteGroupListMember = (listId: string, memberId: string) =>
  api.delete(`/group-lists/${listId}/members/${memberId}`);

// Bulk Campaigns
export type BulkCampaignOptions = {
  minDelayMs: number;
  maxDelayMs: number;
  batchSize: number;
  batchPauseMs: number;
  shuffle: boolean;
  appendSuffix: boolean;
  suffixType: "invisible" | "hex";
  suffixLength: number;
  sendTypingIndicator: boolean;
  markReadBeforeSend: boolean;
  maxRecipients: number;
  sendStartHour: number;
  sendEndHour: number;
  dailyLimit: number;
  checkNumberExists: boolean;
  respectOptOut: boolean;
};
export type CampaignResult = {
  recipient: string;
  status: "sent" | "failed" | "skipped";
  error: string | null;
  sent_at: string | null;
};
export type Campaign = {
  id: string;
  list_type: "contact" | "group";
  list_id: string;
  message_payload: Record<string, unknown>;
  options: BulkCampaignOptions;
  status: "pending" | "queued" | "running" | "waiting" | "completed" | "failed" | "cancelled";
  total_count: number;
  sent_count: number;
  failed_count: number;
  skipped_count: number;
  created_at: string;
  started_at: string | null;
  completed_at: string | null;
  queuePosition: number | null;
};
export type CampaignDetail = Campaign & { results: CampaignResult[] };

export const listCampaigns = (instanceId: string) =>
  api.get<Campaign[]>(`/instances/${instanceId}/campaigns`);
export const getCampaign = (instanceId: string, campaignId: string) =>
  api.get<CampaignDetail>(`/instances/${instanceId}/campaigns/${campaignId}`);
export const createCampaign = (
  instanceId: string,
  data: {
    list_type: "contact" | "group";
    list_id: string;
    message: Record<string, unknown>;
    options?: Partial<BulkCampaignOptions>;
  }
) => api.post<{ id: string; status: string }>(`/instances/${instanceId}/campaigns`, data);
export const cancelCampaign = (instanceId: string, campaignId: string) =>
  api.post(`/instances/${instanceId}/campaigns/${campaignId}/cancel`);

// Public (no auth)
export const getPublicConfig = () =>
  api.get<{ contactEmail: string }>("/public/config");

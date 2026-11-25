import { invoke } from "@tauri-apps/api/core";

export interface Account {
  id: number;
  email: string;
  display_name: string;
  username: string;
  imap_host: string;
  imap_port: number;
  smtp_host: string;
  smtp_port: number;
}

export interface NewAccount {
  email: string;
  display_name: string;
  username?: string;
  password: string;
  imap_host: string;
  imap_port: number;
  smtp_host: string;
  smtp_port: number;
}

export interface MessageSummary {
  id: number;
  account_id: number;
  subject: string;
  from_name: string;
  from_addr: string;
  date: number;
  snippet: string;
  is_read: boolean;
  is_flagged: boolean;
  has_unsubscribe: boolean;
  to_addrs: string;
  has_attachments: boolean;
}

export interface MessageDetail extends MessageSummary {
  body_text: string;
  body_html: string | null;
  list_unsubscribe: string | null;
}

export type ModelKind = "chat" | "embedding";
export type Provider = "openai_compat" | "ollama" | "anthropic";

export interface ModelConfig {
  id: number;
  name: string;
  kind: ModelKind;
  provider: Provider;
  base_url: string;
  model: string;
  is_local: boolean;
  is_default: boolean;
  has_api_key: boolean;
}

export interface ModelInput {
  id?: number;
  name: string;
  kind: ModelKind;
  provider: Provider;
  base_url: string;
  model: string;
  is_default: boolean;
  api_key?: string;
}

export type Action = "mark_read" | "mark_unread" | "flag" | "unflag" | "archive" | "trash" | "restore" | "delete_forever";
export type FolderRole = "inbox" | "sent" | "drafts" | "archive" | "junk" | "trash";
export interface FolderStat { role: FolderRole; unread: number; total: number }
export interface ActionReport { done: number; failed: string[] }
export type UnsubOutcome =
  | { kind: "done"; value: string }
  | { kind: "open_url"; value: string }
  | { kind: "mailto"; value: string }
  | { kind: "unavailable"; value: string };
export interface Proposal {
  message_id: number;
  subject: string;
  from: string;
  action: "mark_read" | "archive" | "trash" | "unsubscribe";
  reason: string;
}

export interface EmbedProgress { done: number; remaining: number }
export interface Hit extends MessageSummary { score: number }

export interface Activity {
  id: number; ts: number; subject: string; from_addr: string; action: string;
  source: string; status: string; undoable: boolean; undone: boolean;
}

export interface SyncResult { new: number; changed: number; missing: string[]; errors: string[] }
export interface AttachmentRef { path: string; name: string; size: number }
export interface AttachmentInfo { index: number; name: string; mime: string; size: number }
export interface MessageParts { attachments: AttachmentInfo[]; inline: Record<string, string> }
export interface DraftData {
  account_id: number; to: string[]; cc: string[]; bcc: string[]; subject: string; body: string;
  in_reply_to: string | null; references: string | null; message_id: string | null; attachments: AttachmentRef[];
}
export interface OutgoingMail {
  account_id: number; to: string[]; cc: string[]; bcc: string[]; subject: string; body: string;
  in_reply_to?: string | null; references?: string | null; attachments?: string[]; draft_message_id?: string | null;
}
export interface ReplyContext {
  account_id: number; to: string[]; cc: string[]; subject: string; quote: string;
  in_reply_to: string | null; references: string | null; attachments: AttachmentRef[];
}
export interface Suggestion { label: string; text: string }
export type RewriteMode = "professional" | "friendly" | "shorter" | "longer" | "fix" | "custom";

export const api = {
  sendMail: (mail: OutgoingMail) => invoke<string>("send_mail", { mail }),
  replyContext: (id: number, mode: "reply" | "reply_all" | "forward") => invoke<ReplyContext>("reply_context", { id, mode }),
  aiSuggestReplies: (messageId: number) => invoke<Suggestion[]>("ai_suggest_replies", { messageId }),
  aiRewrite: (text: string, mode: RewriteMode, instruction?: string) => invoke<string>("ai_rewrite", { text, mode, instruction }),
  aiDraft: (instruction: string, replyTo?: number) => invoke<string>("ai_draft", { instruction, replyTo }),
  setAiCancel: (value: boolean) => invoke<void>("set_ai_cancel", { value }),
  loadOlder: (id: number, count = 200, role?: FolderRole) => invoke<number>("load_older", { id, count, role }),
  countMessages: (a: { accountId?: number; query?: string; folder?: FolderRole }) => invoke<number>("count_messages", a),
  listMessageIds: (a: { accountId?: number; query?: string; folder?: FolderRole }) => invoke<number[]>("list_message_ids", a),
  getSettings: () => invoke<Record<string, string>>("get_settings"),
  setSetting: (key: string, value: string) => invoke<void>("set_setting", { key, value }),
  listActivity: (limit = 200) => invoke<Activity[]>("list_activity", { limit }),
  undoAction: (id: number) => invoke<string>("undo_action", { id }),
  embedPending: (batches = 4) => invoke<EmbedProgress>("embed_pending", { batches }),
  semanticSearch: (query: string, accountId?: number, limit = 50, folder?: FolderRole) => invoke<Hit[]>("semantic_search", { query, accountId, limit, folder }),
  applyActions: (ids: number[], action: Action, source = "user") => invoke<ActionReport>("apply_actions", { ids, action, source }),
  unsubscribe: (id: number, source = "user") => invoke<UnsubOutcome>("unsubscribe", { id, source }),
  summarize: (id: number) => invoke<string>("summarize_message", { id }),
  proposeActions: (instruction: string, messageIds: number[]) => invoke<Proposal[]>("propose_actions", { instruction, messageIds }),
  listAccounts: () => invoke<Account[]>("list_accounts"),
  addAccount: (input: NewAccount) => invoke<Account>("add_account", { input }),
  removeAccount: (id: number) => invoke<void>("remove_account", { id }),
  syncAccount: (id: number, roles?: FolderRole[]) => invoke<SyncResult>("sync_account", { id, roles }),
  saveDraft: (mail: OutgoingMail, messageId?: string | null) => invoke<string>("save_draft", { mail, messageId }),
  openDraft: (id: number) => invoke<DraftData>("open_draft", { id }),
  deleteDraft: (accountId: number, messageId: string) => invoke<void>("delete_draft", { accountId, messageId }),
  messageParts: (id: number) => invoke<MessageParts>("message_parts", { id }),
  saveAttachment: (id: number, index: number, path: string) => invoke<void>("save_attachment", { id, index, path }),
  attachmentInfo: (paths: string[]) => invoke<AttachmentRef[]>("attachment_info", { paths }),
  folderStats: (accountId?: number) => invoke<FolderStat[]>("folder_stats", { accountId }),
  listMessages: (a: { accountId?: number; query?: string; limit?: number; offset?: number; folder?: FolderRole }) =>
    invoke<MessageSummary[]>("list_messages", a),
  getMessage: (id: number) => invoke<MessageDetail>("get_message", { id }),

  listModels: () => invoke<ModelConfig[]>("list_models"),
  saveModel: (input: ModelInput) => invoke<ModelConfig>("save_model", { input }),
  deleteModel: (id: number) => invoke<void>("delete_model", { id }),
  testModel: (id: number) => invoke<string>("test_model", { id }),
  getLocalOnly: () => invoke<boolean>("get_local_only"),
  setLocalOnly: (value: boolean) => invoke<void>("set_local_only", { value }),
};

export const errText = (e: unknown) => (typeof e === "string" ? e : String(e));

export const fmtSize = (n: number) => (n < 1024 ? `${n} B` : n < 1048576 ? `${(n / 1024).toFixed(0)} KB` : `${(n / 1048576).toFixed(1)} MB`);

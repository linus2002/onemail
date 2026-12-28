import { dayKey, fmt as fmtDate } from "../time";
export type FolderKind = "inbox" | "drafts" | "templates" | "snoozed" | "sent" | "spam" | "trash" | "outbox" | "archive" | "custom";

export interface Folder { id: string; name: string; kind: FolderKind; parentId: string | null; position: number; color: string | null; total: number; unread: number }
export interface Tag { id: string; name: string; color: string; position: number }
export interface SavedSearch { id: string; name: string; query: string }
export interface Mailbox { id: string; address: string; displayName: string; kind: string; permission: string; quotaBytes: number; usedBytes: number; aliases?: string[]; domainAliasAddresses?: string[]; sendAs?: string[]; unread?: number }

/**
 * What a mailbox permission allows, as the server decides it (src/server/auth/authz.ts): read only reads; write also
 * organizes (read state, flags, folders, drafts, reminders); delegate also sends; owner also administers.
 */
export function mailboxCan(permission: string | null | undefined, cap: "read" | "write" | "send" | "admin"): boolean {
  const grants: Record<string, string[]> = { owner: ["read", "write", "send", "admin"], delegate: ["read", "write", "send"], write: ["read", "write"], read: ["read"] };
  return Boolean(permission && grants[permission]?.includes(cap));
}
export interface Address { name?: string; address: string }

export interface ListItem {
  id: string; conversationId: string | null; threadCount: number; folderId: string; subject: string; fromAddress: string | null; fromName: string | null;
  toList: Address[]; snippet: string; receivedAt: string; isRead: boolean; flag: "none" | "info" | "important" | "followup"; priority: string;
  hasAttachments: boolean; sizeBytes: number; isArchived: boolean; snoozedUntil: string | null; tagIds: string[];
  assignedUserId?: string | null; handled?: boolean;
  /** Outbox: when it is due to go. */
  scheduledSendAt?: string | null;
}

export interface Attachment { id: string; filename: string; contentType: string; sizeBytes: number; contentId: string | null; isInline: boolean; scanStatus?: "unscanned" | "clean" | "infected" | "too_large" }

export interface MessageDetail extends Omit<ListItem, "threadCount" | "tagIds"> {
  ccList: Address[]; bccList: Address[]; replyTo: Address[]; htmlBody: string | null; textBody: string | null; sentAt: string | null;
  messageIdHeader: string | null; direction: "inbound" | "outbound" | "local"; isAnswered: boolean; isForwarded: boolean;
  readReceiptRequested: boolean; spamScore: number | null; authResults: Record<string, string> | null; headers: [string, string][] | null;
  /** Smart views: received bulk mail sorted as a newsletter or a notification. */
  category?: "newsletter" | "notification" | null;
  /** Sender's BIMI logo (authenticated mail only), or null. */
  brandLogo?: string | null;
  /** S/MIME (server: mail/smime.ts): what was asked for when sending, and what was found when receiving. */
  smime?: { request?: { sign: boolean; encrypt: boolean }; status?: {
    encrypted?: { decrypted: boolean; reason?: string };
    signed?: { valid: boolean; trusted: boolean; reason?: string; revocation?: "good" | "revoked" | "unknown"; fromMatches: boolean; signer: { name: string; emails: string[]; issuer: string; notAfter: string } | null };
  } } | null;
  /** OpenPGP (server: mail/pgp.ts). */
  pgp?: { request?: { sign: boolean; encrypt: boolean }; status?: { encrypted?: { decrypted: boolean; reason?: string }; signed?: { valid: boolean; reason?: string; fingerprint: string | null; fromMatches: boolean; known: boolean; partial?: boolean } } } | null;
  /** Confidential mail: readable through links until expiresAt, unless revokedAt. */
  confidential?: { expiresDays: number; passcode: boolean; expiresAt?: string; revokedAt?: string } | null;
  attachments: Attachment[]; tagIds: string[]; deliveries: { recipient: string; state: string; lastError: string | null }[]; scheduledSendAt: string | null;
  sendRepeat?: { freq: "daily" | "weekdays" | "weekly" | "monthly"; endsOn?: string; remaining?: number } | null;
  recalledAt?: string | null; recallResult?: RecallResult | null;
  handledByUserId?: string | null; handledAt?: string | null;
  /** Mailing list unsubscribe (server: mail/unsubscribe.ts). */
  unsubscribe?: { method: "one_click" | "mailto" | "link"; target: string; listKey: string; doneAt: string | null } | null;
  /** "Remind me if no reply" on sent mail (server: mail/reply-reminders.ts). */
  replyReminder?: { remindAt: string; status: "pending" | "replied" | "reminded" } | null;
  /** The conversation is muted (server: mail/mute.ts). */
  muted?: boolean;
}

/** Server: RecallResult in db/schema.ts. */
export interface RecallResult { recalled: string[]; alreadyRead: string[]; kept: string[]; outside: string[] }

export interface Preferences {
  appearance: { theme: "system" | "light" | "white" | "vintage" | "dark"; accent: string; density: "classic" | "compact" | "super_compact"; readingPane: "vertical" | "horizontal" | "off"; showSnippet: boolean; fontSize: "small" | "medium" | "large" };
  reading: { markRead: "on_open" | "after_delay" | "on_change" | "never"; markReadDelaySeconds: number; remoteImages: "always" | "ask"; time24h: boolean };
  conversation: { enabled: boolean; latestOnTop: boolean; subjectGrouping: boolean };
  compose: { editor: "rich" | "plain"; undoSendSeconds: 0 | 5 | 10 | 20 | 30; fontFamily: string; fontSize: string; showCcBcc: boolean; autoAddContacts: boolean; signaturePlacement: "above_quote" | "below_quote" };
  general: { timezone: string; language: string; keyboardShortcuts: boolean; desktopNotifications: boolean; startup: "inbox" | "last" };
  region: { timeZone: string; locale: string; dateOrder: "auto" | "dmy" | "mdy" | "ymd"; weekStart: "auto" | "0" | "1" | "6"; language: string; deviceTimeZone: string };
  snoozePresets: { label: string; minutes: number }[];
  notifications: { newMail: boolean; preview: boolean; sharedMailboxes: string[] };
  /** Per-folder settings (Settings → Folders); server: settings/preferences.ts. */
  folders: { notify: string[]; quiet: string[]; flat: string[] };
  /** Smart views shown in the folder pane (Settings → Folders); server: settings/preferences.ts. */
  views?: { newsletters: boolean; notifications: boolean; important?: boolean };
  /** Checks before sending (Settings → Compose); server: settings/preferences.ts. */
  sendWarnings?: { attachment: boolean; external: boolean; emptySubject: boolean; replyAll: boolean; replyAllThreshold: number };
}

/** Folder kinds whose new mail can notify (server: NOTIFIABLE_FOLDER_KINDS). */
export const notifiableFolder = (f: { kind: string }) => f.kind === "inbox" || f.kind === "custom";

/** Whether new mail in this folder notifies (server: folderNotifies). An Inbox does unless silenced; another folder only when turned on. */
export function folderNotifies(prefs: Pick<Preferences, "folders">, f: { id: string; kind: string }): boolean {
  if (!notifiableFolder(f)) return false;
  const fs = prefs.folders ?? { notify: [], quiet: [], flat: [] };
  return f.kind === "inbox" ? !fs.quiet.includes(f.id) : fs.notify.includes(f.id);
}

/** Whether a folder's list is grouped into conversations: conversation view is on and the folder isn't set to single messages. */
export const conversationIn = (prefs: Pick<Preferences, "conversation" | "folders">, folderId?: string | null) =>
  prefs.conversation.enabled && !(folderId && prefs.folders?.flat.includes(folderId));

export type View =
  | { kind: "folder"; folderId: string }
  | { kind: "unread" } | { kind: "flagged"; flag?: "info" | "important" | "followup" } | { kind: "archived" } | { kind: "attachments" } | { kind: "all" }
  /** Smart views (server: mail/smart-views.ts), and the attachments browser (files, not messages). */
  | { kind: "newsletters" } | { kind: "notifications" } | { kind: "files" } | { kind: "important" }
  | { kind: "tag"; tagId: string }
  /** Shared mailboxes. */
  | { kind: "assigned"; who: "me" | "none" | "open" };

export type Action =
  | { op: "mark_read" } | { op: "mark_unread" } | { op: "flag"; flag: ListItem["flag"] } | { op: "move"; folderId: string } | { op: "copy"; folderId: string }
  | { op: "trash" } | { op: "restore" } | { op: "delete_forever" } | { op: "spam" } | { op: "not_spam" } | { op: "archive" } | { op: "unarchive" }
  | { op: "snooze"; until: string } | { op: "unsnooze" } | { op: "tag_add"; tagId: string } | { op: "tag_remove"; tagId: string }
  | { op: "restore_folders"; folders: { id: string; folderId: string }[] }
  | { op: "restore_flags"; flags: { id: string; flag: "none" | "info" | "important" | "followup" }[] };


/** Compact date for lists, in the chosen time zone and formats (the 12/24-hour choice comes from Language & region). */
export function formatDate(iso: string, _time24h?: boolean): string {
  const d = new Date(iso);
  const now = new Date();
  if (dayKey(d) === dayKey(now)) return fmtDate(d, "time");
  if (dayKey(d).slice(0, 4) === dayKey(now).slice(0, 4)) return fmtDate(d, "dayMonth");
  return fmtDate(d, "dateLong");
}

/** Addresses as typed in a To / Cc field: "Name" <address>, comma-separated. */
export const formatAddressList = (l: { name?: string; address: string }[]) => l.map((a) => (a.name ? `"${a.name}" <${a.address}>` : a.address)).join(", ");

export function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 ** 2) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 ** 3) return `${(bytes / 1024 ** 2).toFixed(1)} MB`;
  return `${(bytes / 1024 ** 3).toFixed(2)} GB`;
}

export function displayFrom(m: { fromName: string | null; fromAddress: string | null }): string {
  return m.fromName || m.fromAddress || "(unknown sender)";
}

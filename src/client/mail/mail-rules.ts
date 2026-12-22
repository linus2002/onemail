/**
 * Small rules shared by the mail screens, kept free of React so they can be tested on their own.
 */
import { conversationIn, folderNotifies, type Preferences, type View } from "./types";

/**
 * Why new mail in this mailbox doesn't notify the person whatever the folder says (the server's rule, web-push.ts):
 * "off" when new-mail notifications are off; a shared mailbox only notifies the members who turned it on under
 * Notifications; someone else's mailbox opened by delegation never notifies. null: the folder choices apply.
 */
export function mailboxNotifyBlock(prefs: Pick<Preferences, "notifications">, mailbox: { id: string; kind: string; permission: string }): "off" | "shared" | "delegated" | null {
  if (!prefs.notifications.newMail) return "off";
  if (mailbox.kind === "shared") return prefs.notifications.sharedMailboxes.includes(mailbox.id) ? null : "shared";
  return mailbox.permission === "owner" ? null : "delegated";
}

/** Whether new mail in this folder shows a desktop notification in the open tab: the same rule as a push, and the tab's own switch. */
export function tabNotifies(prefs: Pick<Preferences, "notifications" | "folders" | "general">, mailbox: { id: string; kind: string; permission: string }, folder: { id: string; kind: string }): boolean {
  return prefs.general.desktopNotifications && mailboxNotifyBlock(prefs, mailbox) === null && folderNotifies(prefs, folder);
}

/**
 * Whether what is shown is grouped into conversations: the one rule for the list, marking a conversation read and
 * the reader. A folder follows its own choice; Unread, All mail, Flagged and searches follow the general setting;
 * any order other than by date lists single messages.
 */
export function conversationView(prefs: Pick<Preferences, "conversation" | "folders">, view: View | null | undefined, query: string, sort: string): boolean {
  return conversationIn(prefs, !query && view?.kind === "folder" ? view.folderId : null) && sort.startsWith("date");
}

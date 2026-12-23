/** What the chat API (src/server/chat) returns, as the panel uses it. Dates arrive as ISO strings. */
export type Presence = "available" | "busy" | "away" | "idle" | "offline";
export type ManualStatus = "available" | "busy" | "away" | "offline";
export type Kind = "dm" | "group" | "channel";

export interface ConversationItem {
  id: string; kind: Kind; title: string; name: string | null; description: string; visibility: "public" | "private";
  role: "owner" | "member"; pinned: boolean; muted: boolean; unread: number; lastMessageAt: string;
  members?: { id: string; name: string }[]; otherUserId: string | null; presence: Presence | null;
  lastMessage: { senderName: string; mine: boolean; body: string; deleted: boolean; createdAt: string } | null;
}

export interface ConversationDetail {
  id: string; kind: Kind; name: string | null; description: string; visibility: "public" | "private"; title: string; meId: string;
  /** Active members; 1: the person is the last one. */
  memberCount: number;
  role: "owner" | "member"; pinned: boolean; muted: boolean; lastReadAt: string;
  members: { id: string; name: string; email: string; role: "owner" | "member"; presence: Presence }[];
}

export interface ChatMessage {
  id: string; conversationId: string; parentId: string | null; senderId: string | null; senderName: string;
  body: string; mentions: string[]; createdAt: string; editedAt: string | null; deleted: boolean; mine: boolean;
  pinned: boolean; replyCount: number; lastReplyAt: string | null;
  /** Each emoji once, in the order first used; names: who reacted (the first 20). */
  reactions: Reaction[]; files: ChatFile[];
  conversationTitle?: string; conversationKind?: Kind;
}

export interface Reaction { emoji: string; count: number; mine: boolean; names: string[] }
export interface ChatFile { id: string; filename: string; contentType: string; sizeBytes: number; scanStatus: string }

/** nextBefore: the id of the oldest message (or reply) shown, to page back from; null when there are no older ones. */
export interface MessagePage { messages: ChatMessage[]; nextBefore: string | null; lastReadAt: string }
export interface ThreadView { root: ChatMessage; replies: ChatMessage[]; lastReadAt: string | null; nextBefore: string | null }
export interface ThreadItem { root: ChatMessage; replyCount: number; lastReplyAt: string; unread: boolean; conversationTitle: string; conversationKind: Kind }
export interface Person { id: string; name: string; email: string; jobTitle: string | null; presence: Presence; group: "recent" | "frequent" | "other" }
export interface ChannelItem { id: string; name: string; description: string; memberCount: number }
export interface SearchResult { people: Person[]; conversations: ConversationItem[]; channels: ChannelItem[]; messages: ChatMessage[] }
export interface Pins { conversations: ConversationItem[]; messages: ChatMessage[] }

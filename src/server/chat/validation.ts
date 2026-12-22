/** Input checks for team chat (server/chat/service.ts). */
import { z } from "zod";

export const MAX_MESSAGE_CHARS = 4000;
export const MAX_PAGE = 100;
/** An emoji with skin tone, joiners and the like fits easily; anything longer isn't one emoji. */
export const MAX_EMOJI_CHARS = 32;

const uuid = z.string().uuid();
export const idSchema = uuid;

export const messageInput = z.object({
  body: z.string().max(MAX_MESSAGE_CHARS, "A message can be at most 4000 characters"),
  parentId: uuid.nullish(),
  mentions: z.array(uuid).max(50).default([]),
  fileIds: z.array(uuid).max(20, "A message can have at most 20 files").default([]),
});
export const reactionInput = z.object({ emoji: z.string().min(1).max(MAX_EMOJI_CHARS, "Choose an emoji to react with") });
export const editInput = z.object({ body: z.string().max(MAX_MESSAGE_CHARS, "A message can be at most 4000 characters") });

export const startChatInput = z.object({
  userIds: z.array(uuid).min(1).max(50),
  name: z.string().trim().max(80).optional(),
});

export const channelInput = z.object({
  name: z.string().trim().min(1).max(80),
  description: z.string().trim().max(500).default(""),
  visibility: z.enum(["public", "private"]).default("public"),
  userIds: z.array(uuid).max(500).default([]),
});

export const membersInput = z.object({ userIds: z.array(uuid).min(1).max(500) });

export const conversationPatch = z.object({
  name: z.string().trim().min(1).max(80).optional(),
  description: z.string().trim().max(500).optional(),
  muted: z.boolean().optional(),
  pinned: z.boolean().optional(),
});

export const pageQuery = z.object({
  before: z.string().datetime({ offset: true }).optional(),
  limit: z.coerce.number().int().min(1).max(MAX_PAGE).default(50),
});

export const searchQuery = z.string().trim().max(100).default("");

export const presenceInput = z.object({ status: z.enum(["available", "busy", "away", "offline"]) });
export const heartbeatInput = z.object({ active: z.boolean().default(true) }).default({ active: true });

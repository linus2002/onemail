/** Input checks for team chat (server/chat/service.ts). */
import { z } from "zod";

export const MAX_MESSAGE_CHARS = 4000;
export const MAX_PAGE = 100;

const uuid = z.string().uuid();
export const idSchema = uuid;

export const messageInput = z.object({
  body: z.string().max(MAX_MESSAGE_CHARS, "A message can be at most 4000 characters"),
  parentId: uuid.nullish(),
  mentions: z.array(uuid).max(50).default([]),
});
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

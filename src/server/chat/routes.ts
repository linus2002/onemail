/** JSON routes for team chat (service.ts). Every route needs a signed-in person; the service checks membership. */
import type { RouteRegistrar } from "../api/router";
import * as chat from "./service";
import * as v from "./validation";

export function registerChatRoutes(route: RouteRegistrar) {
  const id = (s: string | undefined) => v.idSchema.parse(s);

  route("GET", "chat/summary", ({ user }) => chat.summary(user.userId));
  route("GET", "chat/conversations", ({ user, query }) => {
    const kind = query.get("kind");
    return chat.listConversations(user.userId, kind === "chats" || kind === "channels" ? kind : "all");
  });
  route("POST", "chat/conversations", ({ user, body }) => chat.startChat(user.userId, v.startChatInput.parse(body)));
  route("GET", "chat/conversations/:id", ({ user, params }) => chat.getConversation(user.userId, id(params.id)));
  route("PATCH", "chat/conversations/:id", ({ user, params, body }) => chat.updateConversation(user.userId, id(params.id), v.conversationPatch.parse(body)));
  route("POST", "chat/conversations/:id/join", ({ user, params }) => chat.joinChannel(user.userId, id(params.id)));
  route("POST", "chat/conversations/:id/leave", ({ user, params }) => chat.leaveConversation(user.userId, id(params.id)));
  route("POST", "chat/conversations/:id/members", ({ user, params, body }) => chat.addMembers(user.userId, id(params.id), v.membersInput.parse(body).userIds));
  route("POST", "chat/conversations/:id/read", ({ user, params }) => chat.markRead(user.userId, id(params.id)));
  route("GET", "chat/conversations/:id/messages", ({ user, params, query }) => {
    const q = v.pageQuery.parse({ before: query.get("before") ?? undefined, limit: query.get("limit") ?? undefined });
    return chat.listMessages(user.userId, id(params.id), { before: q.before ? new Date(q.before) : undefined, limit: q.limit });
  });
  route("POST", "chat/conversations/:id/messages", ({ user, params, body }) => chat.postMessage(user.userId, id(params.id), v.messageInput.parse(body)));

  route("PATCH", "chat/messages/:id", ({ user, params, body }) => chat.editMessage(user.userId, id(params.id), v.editInput.parse(body).body));
  route("DELETE", "chat/messages/:id", ({ user, params }) => chat.deleteMessage(user.userId, id(params.id)));
  route("GET", "chat/messages/:id/thread", ({ user, params }) => chat.getThread(user.userId, id(params.id)));
  route("POST", "chat/messages/:id/thread/read", ({ user, params }) => chat.markThreadRead(user.userId, id(params.id)));
  route("POST", "chat/messages/:id/pin", ({ user, params }) => chat.pinMessage(user.userId, id(params.id), true));
  route("DELETE", "chat/messages/:id/pin", ({ user, params }) => chat.pinMessage(user.userId, id(params.id), false));

  route("POST", "chat/channels", ({ user, body }) => chat.createChannel(user.userId, v.channelInput.parse(body)));
  route("GET", "chat/channels/browse", ({ user, query }) => chat.browseChannels(user.userId, v.searchQuery.parse(query.get("q") ?? "")));
  route("GET", "chat/threads", ({ user }) => chat.listThreads(user.userId));
  route("GET", "chat/pins", ({ user }) => chat.listPins(user.userId));
  route("GET", "chat/mentions", ({ user }) => chat.listMentions(user.userId));
  route("GET", "chat/people", ({ user, query }) => chat.listPeople(user.userId, v.searchQuery.parse(query.get("q") ?? "")));
  route("GET", "chat/search", ({ user, query }) => chat.search(user.userId, v.searchQuery.parse(query.get("q") ?? "")));

  route("GET", "chat/presence", ({ user }) => chat.myPresence(user.userId));
  route("PUT", "chat/presence", ({ user, body }) => chat.setStatus(user.userId, v.presenceInput.parse(body).status));
  route("POST", "chat/presence/heartbeat", async ({ user, body }) => {
    await chat.heartbeat(user.userId, v.heartbeatInput.parse(body ?? {}).active);
    return chat.myPresence(user.userId);
  });
}

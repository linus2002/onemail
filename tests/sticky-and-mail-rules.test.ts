import { describe, expect, it } from "vitest";
import { clampPos, FLOAT_W, KEEP_VISIBLE, LEGACY_POS_KEY, parsePositions, positionsKey, prunePositions, readPositions, writePositions } from "@/client/mail/sticky-positions";
import { conversationView, mailboxNotifyBlock, tabNotifies } from "@/client/mail/mail-rules";

const memoryStore = (init: Record<string, string> = {}) => {
  const m = new Map(Object.entries(init));
  return { getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => void m.set(k, v), removeItem: (k: string) => void m.delete(k), m };
};

describe("sticky note positions", () => {
  it("keeps only well-formed entries", () => {
    expect(parsePositions('{"a":{"x":1,"y":2},"b":{"x":"1","y":2},"c":null}')).toEqual({ a: { x: 1, y: 2 } });
    expect(parsePositions("not json")).toEqual({});
    expect(parsePositions("[1,2]")).toEqual({});
  });

  it("keeps a note reachable inside the window", () => {
    expect(clampPos({ x: 5000, y: 5000 }, 1000, 800)).toEqual({ x: 1000 - KEEP_VISIBLE, y: 800 - KEEP_VISIBLE });
    expect(clampPos({ x: -5000, y: -10 }, 1000, 800)).toEqual({ x: KEEP_VISIBLE - FLOAT_W, y: 0 });
    expect(clampPos({ x: 100.4, y: 50.6 }, 1000, 800)).toEqual({ x: 100, y: 51 });
  });

  it("drops positions of notes that no longer exist", () => {
    expect(prunePositions({ a: { x: 1, y: 1 }, b: { x: 2, y: 2 } }, ["b"])).toEqual({ b: { x: 2, y: 2 } });
  });

  it("are kept per person, moving the old shared key to the first person once, clamped on reading", () => {
    const s = memoryStore({ [LEGACY_POS_KEY]: JSON.stringify({ n1: { x: 9000, y: 10 } }) });
    expect(readPositions("u1", 1000, 800, s)).toEqual({ n1: { x: 1000 - KEEP_VISIBLE, y: 10 } });
    expect(s.m.has(LEGACY_POS_KEY)).toBe(false);
    expect(s.m.has(positionsKey("u1"))).toBe(true);
    expect(readPositions("u2", 1000, 800, s)).toEqual({});
    writePositions("u2", { n2: { x: 3, y: 4 } }, s);
    expect(readPositions("u2", 1000, 800, s)).toEqual({ n2: { x: 3, y: 4 } });
    expect(readPositions("u1", 1000, 800, s)).toEqual({ n1: { x: 1000 - KEEP_VISIBLE, y: 10 } });
  });
});

describe("desktop notification in the open tab", () => {
  const inbox = { id: "00000000-0000-4000-8000-000000000001", kind: "inbox" };
  const custom = { id: "00000000-0000-4000-8000-000000000002", kind: "custom" };
  const own = { id: "00000000-0000-4000-8000-0000000000b1", kind: "user", permission: "owner" };
  const team = { id: "00000000-0000-4000-8000-0000000000b2", kind: "shared", permission: "write" };
  const delegated = { id: "00000000-0000-4000-8000-0000000000b3", kind: "user", permission: "send" };
  const prefs = (o: { newMail?: boolean; desktop?: boolean; shared?: string[]; notify?: string[]; quiet?: string[] } = {}) => ({
    notifications: { newMail: o.newMail ?? true, preview: true, sharedMailboxes: o.shared ?? [] },
    general: { desktopNotifications: o.desktop ?? true } as never,
    folders: { notify: o.notify ?? [], quiet: o.quiet ?? [], flat: [] },
  });

  it("follows the folder choices, new-mail notifications and the server's mailbox rule", () => {
    expect(tabNotifies(prefs(), own, inbox)).toBe(true);
    expect(tabNotifies(prefs({ quiet: [inbox.id] }), own, inbox)).toBe(false);
    expect(tabNotifies(prefs(), own, custom)).toBe(false);
    expect(tabNotifies(prefs({ notify: [custom.id] }), own, custom)).toBe(true);
    expect(tabNotifies(prefs({ newMail: false }), own, inbox)).toBe(false);
    expect(tabNotifies(prefs({ desktop: false }), own, inbox)).toBe(false);
    expect(tabNotifies(prefs(), team, inbox)).toBe(false);
    expect(tabNotifies(prefs({ shared: [team.id] }), team, inbox)).toBe(true);
    expect(tabNotifies(prefs(), delegated, inbox)).toBe(false);
    expect(mailboxNotifyBlock(prefs(), team)).toBe("shared");
    expect(mailboxNotifyBlock(prefs(), delegated)).toBe("delegated");
    expect(mailboxNotifyBlock(prefs({ newMail: false }), own)).toBe("off");
  });
});

describe("conversation view of what is shown", () => {
  const folder = "00000000-0000-4000-8000-000000000002";
  const p = (enabled: boolean, flat: string[] = []) => ({ conversation: { enabled, latestOnTop: true, subjectGrouping: false }, folders: { notify: [], quiet: [], flat } });
  it("is the folder's choice in a folder, the general setting elsewhere, and off when not sorted by date", () => {
    expect(conversationView(p(true, [folder]), { kind: "folder", folderId: folder }, "", "date_desc")).toBe(false);
    expect(conversationView(p(true, [folder]), { kind: "unread" }, "", "date_desc")).toBe(true);
    expect(conversationView(p(true, [folder]), { kind: "folder", folderId: folder }, "hello", "date_desc")).toBe(true);
    expect(conversationView(p(true), { kind: "all" }, "", "size_desc")).toBe(false);
    expect(conversationView(p(false), { kind: "flagged" }, "", "date_desc")).toBe(false);
  });
});

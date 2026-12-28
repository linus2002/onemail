"use client";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { BarChart3, ChevronDown, Copy, Heart, LayoutList, Mail, MessageCircle, MoreHorizontal, Paperclip, Pin, Plus, Rows3, Send, Settings2, UserPlus, Users, X } from "lucide-react";
import { api, ApiError } from "../api";
import { Modal, useMenu, useToast } from "../mail/ui";
import { formatSize } from "../mail/types";
import { dayKey, fmt as fmtDate } from "../time";
import { askConfirm, askPrompt, errText } from "./dialogs";
import { t as tr } from "../i18n";
import { AddPollDialog, emptyPoll, PollCard, PollEditor, pollBody, pollReady, type Poll, type PollDraft } from "./StreamPoll";
import { ActivityLine, GroupEvents, GroupNotes, GroupTasks, SpaceTabs, type Activity, type SpaceTab } from "./GroupSpaces";

interface Group { id: string; name: string; description: string; color: string; role: "moderator" | "member"; memberCount: number; unread: number; postAddress: string | null }
interface Member { userId: string; displayName: string; email: string; role: "moderator" | "member" }
interface Comment { id: string; text: string; html: string; authorName: string | null; createdAt: string; mine: boolean }
interface Post {
  id: string; groupId: string; text: string; html: string; pinned: boolean; createdAt: string; editedAt: string | null; authorName: string | null; authorEmail: string | null;
  groupName: string; groupColor: string; canModerate: boolean; mine: boolean; likes: string[]; likedByMe: boolean; comments: Comment[];
  sharedEmail: { subject: string; from: string; date: string; html: string; snippet: string } | null;
  files?: PostFile[];
  poll?: Poll | null;
  /** An activity entry of the group's tasks, events or notes (GroupSpaces.tsx), instead of text. */
  activity?: Activity | null;
}
interface PostFile { id: string; filename: string; contentType: string; sizeBytes: number; scanStatus?: string }
const MAX_FILE = 25 * 1024 * 1024;
const I = { size: 18, strokeWidth: 1.6 } as const;
const initials = (n: string | null) => (n ?? "?").split(/\s+/).map((w) => w[0]).join("").slice(0, 2).toUpperCase();
const ago = (iso: string) => {
  const s = (Date.now() - new Date(iso).getTime()) / 1000;
  if (s < 60) return tr("just now");
  if (s < 3600) return tr("{n} min ago", { n: Math.floor(s / 60) });
  if (s < 86400) return tr("{n} h ago", { n: Math.floor(s / 3600) });
  return dayKey(new Date(iso)).slice(0, 4) === dayKey(new Date()).slice(0, 4) ? fmtDate(iso, "dayMonth") : fmtDate(iso, "dateLong");
};

/** Textarea with @mention autocomplete over the given members. */
function MentionInput({ value, onChange, members, onMentions, placeholder, rows = 3, onSubmit }: {
  value: string; onChange: (v: string) => void; members: Member[]; onMentions: (ids: string[]) => void; placeholder: string; rows?: number; onSubmit?: () => void;
}) {
  const ref = useRef<HTMLTextAreaElement>(null);
  const [query, setQuery] = useState<string | null>(null);
  const [hi, setHi] = useState(0);
  const picked = useRef(new Map<string, string>()); // displayName → userId
  const matches = query === null ? [] : members.filter((m) => m.displayName.toLowerCase().includes(query.toLowerCase()) || m.email.includes(query.toLowerCase())).slice(0, 6);

  const update = (v: string) => {
    onChange(v);
    const caret = ref.current?.selectionStart ?? v.length;
    const m = /(?:^|\s)@([^\s@]{0,30})$/.exec(v.slice(0, caret));
    setQuery(m ? m[1]! : null);
    setHi(0);
    onMentions([...picked.current.entries()].filter(([name]) => v.includes(`@${name}`)).map(([, id]) => id));
  };
  const pick = (m: Member) => {
    const caret = ref.current?.selectionStart ?? value.length;
    const before = value.slice(0, caret).replace(/@([^\s@]{0,30})$/, `@${m.displayName} `);
    picked.current.set(m.displayName, m.userId);
    update(before + value.slice(caret));
    setQuery(null);
    requestAnimationFrame(() => { ref.current?.focus(); ref.current?.setSelectionRange(before.length, before.length); });
  };
  return (
    <div style={{ position: "relative" }}>
      <textarea ref={ref} className="input" rows={rows} placeholder={placeholder} value={value} onChange={(e) => update(e.target.value)}
        onKeyDown={(e) => {
          if (matches.length) {
            if (e.key === "ArrowDown") { e.preventDefault(); setHi((h) => Math.min(h + 1, matches.length - 1)); return; }
            if (e.key === "ArrowUp") { e.preventDefault(); setHi((h) => Math.max(h - 1, 0)); return; }
            if (e.key === "Enter" || e.key === "Tab") { e.preventDefault(); pick(matches[hi]!); return; }
            if (e.key === "Escape") { setQuery(null); return; }
          }
          if (e.key === "Enter" && (e.ctrlKey || e.metaKey) && onSubmit) { e.preventDefault(); onSubmit(); }
        }} />
      {matches.length > 0 && (
        <div className="suggest" style={{ left: 0 }}>
          {matches.map((m, i) => <button key={m.userId} type="button" className={i === hi ? "on" : undefined} onMouseDown={(e) => { e.preventDefault(); pick(m); }}>{m.displayName} <span className="muted">{m.email}</span></button>)}
        </div>
      )}
    </div>
  );
}

function SharedEmailCard({ email }: { email: NonNullable<Post["sharedEmail"]> }) {
  const [open, setOpen] = useState(false);
  const [h, setH] = useState(120);
  const doc = `<!doctype html><html><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; img-src data:"><base target="_blank"><style>body{margin:0;font:13px/1.5 system-ui,Arial,sans-serif;color:#1f2329}img{max-width:100%}</style></head><body>${email.html}</body></html>`;
  return (
    <div className="shared-email">
      <div className="row"><Mail size={16} strokeWidth={1.6} /><strong className="ellipsis">{email.subject || tr("(no subject)")}</strong></div>
      <div className="muted" style={{ fontSize: 11 }}>{tr("From {sender} · {date}", { sender: email.from, date: fmtDate(email.date) })}</div>
      {open
        ? <iframe title={tr("Shared email")} className="bodyframe" sandbox="allow-same-origin allow-popups allow-popups-to-escape-sandbox" srcDoc={doc} style={{ height: h }}
            onLoad={(e) => setH(Math.min(800, (e.currentTarget.contentDocument?.documentElement.scrollHeight ?? 120) + 8))} />
        : <div className="muted" style={{ fontSize: 11.5 }}>{email.snippet}</div>}
      <button className="btn btn-ghost" style={{ justifySelf: "start", padding: "2px 0" }} onClick={() => setOpen(!open)}>{open ? tr("Hide email") : tr("Show full email")}</button>
    </div>
  );
}

export function StreamsApp({ tick, focusGroupId }: { tick: number; focusGroupId: string | null }) {
  const toast = useToast();
  const menu = useMenu();
  const [groups, setGroups] = useState<Group[]>([]);
  const [groupId, setGroupId] = useState<string | null>(focusGroupId);
  const [members, setMembers] = useState<Member[]>([]);
  const [posts, setPosts] = useState<Post[]>([]);
  const [nextBefore, setNextBefore] = useState<string | null>(null);
  const [draft, setDraft] = useState("");
  const [pending, setPending] = useState<File[]>([]);
  const [pollDraft, setPollDraft] = useState<PollDraft | null>(null);
  const [mentions, setMentions] = useState<string[]>([]);
  const [postGroup, setPostGroup] = useState<string>("");
  const [emailing, setEmailing] = useState(false);
  // Compact view: each post as a short summary (two lines, small pictures); click one to open it in full.
  const [compact, setCompact] = useState(() => typeof window !== "undefined" && localStorage.getItem("rm.streams.compact") === "1");
  const toggleCompact = () => setCompact((c) => { localStorage.setItem("rm.streams.compact", c ? "0" : "1"); return !c; });
  const viewToggle = <button className="icon-btn" title={compact ? tr("Show posts in full") : tr("Compact view")} aria-pressed={compact} onClick={toggleCompact}>{compact ? <LayoutList {...I} /> : <Rows3 {...I} />}</button>;
  const [creating, setCreating] = useState(false);
  const [managing, setManaging] = useState(false);
  const [editing, setEditing] = useState<Post | null>(null);
  // A group's space: its posts, tasks, events or notes. "My Streams" (all groups) shows posts.
  const [space, setSpace] = useState<SpaceTab>("posts");
  const tab: SpaceTab = groupId ? space : "posts";
  const group = groups.find((g) => g.id === groupId) ?? null;
  const [meId, setMeId] = useState("");
  useEffect(() => { api<{ user: { id: string } }>("me").then((r) => setMeId(r.user.id), () => undefined); }, []);

  const loadGroups = useCallback(() => api<Group[]>("streams/groups").then(setGroups, (e: Error) => toast({ text: e.message, kind: "error" })), [toast]);
  // Each load gets a number: an answer for a group that is no longer shown (switching quickly) is dropped.
  const feedVersion = useRef(0);
  const shownCount = useRef(0);
  useEffect(() => { shownCount.current = posts.length; });
  /**
   * "reset": the first page (another group). "more": the next older page. "refresh": as many pages as are shown now,
   * so a new post (or a change) doesn't drop the older posts already loaded with "Load older posts".
   */
  const loadFeed = useCallback(async (mode: "reset" | "more" | "refresh" = "refresh") => {
    const version = mode === "more" ? feedVersion.current : ++feedVersion.current;
    const want = mode === "refresh" ? shownCount.current : 0;
    try {
      let before = mode === "more" ? nextBefore : null;
      let got: Post[] = [];
      let next: string | null = null;
      for (let page = 0; page < 20; page++) {
        const qs = new URLSearchParams({ ...(groupId ? { groupId } : {}), ...(before ? { before } : {}) });
        const r = await api<{ posts: Post[]; nextBefore: string | null }>(`streams/feed?${qs}`);
        if (version !== feedVersion.current) return;
        got = [...got, ...r.posts.filter((p) => !got.some((x) => x.id === p.id))];
        next = r.nextBefore; before = r.nextBefore;
        if (mode !== "refresh" || !next || got.length >= want) break;
      }
      setPosts((cur) => (mode === "more" ? [...cur, ...got.filter((p) => !cur.some((x) => x.id === p.id))] : got));
      setNextBefore(next);
    } catch (e) {
      toast({ text: errText(e), kind: "error" });
      // Only when the group itself is gone (left, deleted, no access): a network blip keeps the person where they are.
      if (groupId && e instanceof ApiError && (e.status === 403 || e.status === 404)) setGroupId(null);
    }
  }, [groupId, nextBefore, toast]);

  useEffect(() => { if (focusGroupId) setGroupId(focusGroupId); }, [focusGroupId]);
  useEffect(() => { void loadGroups(); }, [loadGroups, tick]);
  useEffect(() => { setPosts([]); setNextBefore(null); }, [groupId]); // another group's posts never show under this one
  const feedGroup = useRef(groupId);
  useEffect(() => {
    const mode = feedGroup.current === groupId ? "refresh" : "reset";
    feedGroup.current = groupId;
    void loadFeed(mode);
  }, [groupId, tick]); // eslint-disable-line react-hooks/exhaustive-deps
  // The group "My Streams" posts to: the one picked, while I'm still in it, else the first of my groups.
  const postTo = groups.some((g) => g.id === postGroup) ? postGroup : groups[0]?.id ?? "";
  const target = groupId ?? postTo;
  // Another group's members never suggest mentions here: cleared on switching, and a late answer for it is dropped.
  const membersFor = useRef(target);
  useEffect(() => {
    if (membersFor.current !== target) { membersFor.current = target; setMembers([]); }
    if (!target) return;
    let live = true;
    groupMembers(target, true).then((m) => { if (live) setMembers(m); }, () => { if (live) setMembers([]); });
    return () => { live = false; };
  }, [target, tick]);
  useEffect(() => {
    if (groupId) void api(`streams/groups/${groupId}/read`, { method: "POST" }).then(() => setGroups((gs) => gs.map((g) => (g.id === groupId ? { ...g, unread: 0 } : g))), () => undefined);
  }, [groupId, tick]);

  const [posting, setPosting] = useState(false);
  async function publishPost() {
    if ((!draft.trim() && !pending.length && !pollDraft) || !target || posting || (pollDraft && !pollReady(pollDraft))) return;
    setPosting(true);
    try {
      // The poll goes with the post (one request): a refused poll leaves no post behind.
      const post = await api<{ id: string }>("streams/posts", { body: { groupId: target, text: draft, mentions, withFiles: pending.length > 0, ...(pollDraft ? { poll: pollBody(pollDraft) } : {}) } });
      const failed: string[] = [];
      for (const f of pending) {
        const form = new FormData(); form.append("file", f);
        await api(`streams/posts/${post.id}/files`, { form }).catch((e: unknown) => { failed.push(`${f.name}: ${errText(e)}`); });
      }
      if (failed.length) toast({ text: tr("Not attached: {files}", { files: failed.join("; ") }) });
      // Nothing to show: no text, no poll and no file made it.
      if (!draft.trim() && !pollDraft && failed.length === pending.length) await api(`streams/posts/${post.id}`, { method: "DELETE" }).catch(() => undefined);
      setDraft(""); setMentions([]); setPending([]); setPollDraft(null);
      await loadFeed("refresh");
    } catch (e) { toast({ text: errText(e), kind: "error" }); }
    finally { setPosting(false); }
  }
  const pickFiles = (list: FileList | null) => {
    const files = [...(list ?? [])];
    const big = files.filter((f) => f.size > MAX_FILE);
    if (big.length) toast({ text: tr("Files are limited to 25 MB: {files}", { files: big.map((f) => f.name).join(", ") }) });
    setPending((p) => [...p, ...files.filter((f) => f.size <= MAX_FILE)].slice(0, 20));
  };

  return (
    <div className="app-layout">
      <aside className="app-side">
        <button className="btn btn-primary primary" onClick={() => setCreating(true)}><Plus size={17} strokeWidth={1.6} />{tr("New Group")}</button>
        <button className={`navitem${groupId === null ? " active" : ""}`} onClick={() => setGroupId(null)}><span>{tr("My Streams")}</span></button>
        <div className="section-title">{tr("Groups")}</div>
        {groups.map((g) => (
          <button key={g.id} className={`navitem${groupId === g.id ? " active" : ""}${g.unread ? " unread" : ""}`} onClick={() => setGroupId(g.id)}>
            <span className="dot" style={{ background: g.color }} /><span className="ellipsis">{g.name}</span>{g.unread > 0 && <span className="count">{g.unread}</span>}
          </button>
        ))}
        {groups.length === 0 && <div className="muted" style={{ padding: "2px 22px", fontSize: 11.5 }}>{tr("Create a group to start collaborating with your team.")}</div>}
      </aside>
      <div className="app-main">
        <div className="app-toolbar">
          {group ? <span className="dot" style={{ width: 12, height: 12, borderRadius: 6, background: group.color }} /> : <Users {...I} />}
          <h2>{group ? group.name : tr("My Streams")}</h2>
          {group?.description && <span className="muted ellipsis" style={{ maxWidth: 360 }}>{group.description}</span>}
          {!group && <div className="row" style={{ marginLeft: "auto" }}>{viewToggle}</div>}
          {group && (
            <div className="row" style={{ marginLeft: "auto" }}>
              {viewToggle}
              <button className="btn" onClick={() => setManaging(true)}><Users {...I} />{tr(group.memberCount === 1 ? "{n} member" : "{n} members", { n: group.memberCount })}</button>
              <button className="icon-btn" title={tr("Group options")} onClick={(e) => menu.openAt(e.currentTarget, [
                ...(group.role === "moderator" ? [
                  { label: tr("Rename group…"), onClick: async () => { const name = (await askPrompt(tr("Group name"), group.name))?.trim(); if (name) { try { await api(`streams/groups/${group.id}`, { method: "PATCH", body: { name } }); await loadGroups(); } catch (err) { toast({ text: errText(err), kind: "error" }); } } } },
                  { label: tr("Edit description…"), onClick: async () => { const description = await askPrompt(tr("Description"), group.description, { required: false }); if (description !== null) { try { await api(`streams/groups/${group.id}`, { method: "PATCH", body: { description } }); await loadGroups(); } catch (err) { toast({ text: errText(err), kind: "error" }); } } } },
                  { label: tr("Delete group"), danger: true, onClick: async () => { if (await askConfirm(tr("Delete \"{name}\" and all its posts?", { name: group.name }), { ok: "Delete group", danger: true })) { try { await api(`streams/groups/${group.id}`, { method: "DELETE" }); setGroupId(null); await loadGroups(); } catch (err) { toast({ text: errText(err), kind: "error" }); } } } },
                ] : []),
                { label: tr("Post by email…"), onClick: () => setEmailing(true) },
                { label: tr("Leave group"), danger: true, onClick: async () => {
                  if (!await askConfirm(tr("Leave \"{name}\"?", { name: group.name }), { ok: "Leave group", danger: true })) return;
                  try { await api(`streams/groups/${group.id}/members/${meId}`, { method: "DELETE" }); setGroupId(null); await loadGroups(); }
                  catch (err) { toast({ text: errText(err), kind: "error" }); }
                } },
              ])}><Settings2 {...I} /></button>
            </div>
          )}
        </div>
        <div className="app-body">
          {groupId && <div className="stream-wrap" style={{ paddingBottom: 0 }}><SpaceTabs value={tab} onChange={setSpace} /></div>}
          {groupId && tab !== "posts" && (
            <div id="space-panel" role="tabpanel" aria-labelledby={`space-tab-${tab}`} className="stream-wrap">
              {tab === "tasks" && <GroupTasks key={groupId} groupId={groupId} members={members} tick={tick} />}
              {tab === "events" && <GroupEvents groupId={groupId} tick={tick} />}
              {tab === "notes" && <GroupNotes groupId={groupId} tick={tick} />}
            </div>
          )}
          {tab === "posts" && <div id={groupId ? "space-panel" : undefined} role={groupId ? "tabpanel" : undefined} aria-labelledby={groupId ? "space-tab-posts" : undefined} className={`stream-wrap${compact ? " compact" : ""}`}>
            {groups.length > 0 && (
              <div className="post-card composer-card">
                {!groupId && (
                  <select className="input" style={{ width: "auto" }} value={postTo} onChange={(e) => setPostGroup(e.target.value)} aria-label={tr("Post to group")}>
                    {groups.map((g) => <option key={g.id} value={g.id}>{tr("Post to {name}", { name: g.name })}</option>)}
                  </select>
                )}
                <MentionInput value={draft} onChange={setDraft} members={members} onMentions={setMentions} placeholder={tr("Share an update with your team — type @ to mention someone")} onSubmit={() => void publishPost()} />
                {pending.length > 0 && <div className="row" style={{ flexWrap: "wrap", gap: 6 }}>{pending.map((f, i) => (
                  <span key={`${f.name}-${i}`} className="tag-pill">{f.name} · {formatSize(f.size)} <button className="icon-btn sm" title={tr("Remove")} onClick={() => setPending((p) => p.filter((_, k) => k !== i))}><X size={12} /></button></span>
                ))}</div>}
                {pollDraft && <PollEditor value={pollDraft} onChange={setPollDraft} onRemove={() => setPollDraft(null)} />}
                <div className="row" style={{ justifyContent: "space-between" }}>
                  <div className="row" style={{ gap: 2 }}>
                    <label className="icon-btn sm" title={tr("Attach files (up to 25 MB each)")}><Paperclip size={16} strokeWidth={1.6} /><input type="file" multiple hidden onChange={(e) => { pickFiles(e.target.files); e.target.value = ""; }} /></label>
                    <button type="button" className={`icon-btn sm${pollDraft ? " active" : ""}`} aria-pressed={!!pollDraft} title={tr("Add poll")} aria-label={tr("Add poll")} onClick={() => setPollDraft(pollDraft ? null : emptyPoll())}><BarChart3 size={16} strokeWidth={1.6} /></button>
                  </div>
                  <span className="muted" style={{ fontSize: 11 }} title={"**bold**  *italic*  ~~strike~~  `code`\n- list   1. numbered   > quote   # heading\n``` code block ```\n[text](https://link)"}>{tr("Ctrl+Enter to post · **bold**, *italic*, `code`, - lists, > quotes")}</span>
                  <button className="btn btn-primary" disabled={posting || (!draft.trim() && !pending.length && !pollDraft) || (!!pollDraft && !pollReady(pollDraft))} onClick={() => void publishPost()}><Send size={16} strokeWidth={1.6} />{posting ? tr("Posting…") : tr("Post")}</button>
                </div>
              </div>
            )}
            {posts.map((p) => <PostCard key={p.id} post={p} showGroup={!groupId} compact={compact} members={groupId ? members : null} onChanged={() => loadFeed("refresh")} onEdit={() => setEditing(p)} openMenu={menu.openAt}
              onOpenSpace={(k) => { setGroupId(p.groupId); setSpace(k === "task" ? "tasks" : k === "event" ? "events" : "notes"); }} />)}
            {posts.length === 0 && <div className="empty"><Users size={34} strokeWidth={1.4} /><div>{groups.length ? tr("No posts yet. Start the conversation.") : tr("You are not in any group yet.")}</div></div>}
            {nextBefore && <button className="btn" style={{ justifySelf: "center" }} onClick={() => void loadFeed("more")}>{tr("Load older posts")}</button>}
          </div>}
        </div>
      </div>
      {creating && <CreateGroup onClose={() => setCreating(false)} onCreated={async (id) => { setCreating(false); await loadGroups(); setGroupId(id); }} />}
      {managing && group && <ManageMembers group={group} members={members} onClose={() => setManaging(false)} onChanged={async () => { await loadGroups(); const g = await api<{ members: Member[] }>(`streams/groups/${group.id}`); setMembers(g.members); }} />}
      {emailing && group && <PostByEmail group={group} onClose={() => setEmailing(false)} onChanged={loadGroups} />}
      {editing && <EditPost post={editing} members={groupId === editing.groupId ? members : null} onClose={() => setEditing(null)} onSaved={async () => { setEditing(null); await loadFeed("refresh"); }} />}
      {menu.node}
    </div>
  );
}

/** The members of a post's group, for @mentions: `given` when the feed shows that one group, else loaded once needed. */
/**
 * A group's members, shared by every post of that group on screen (My Streams shows many posts of the same group: one
 * request, not one per post). Kept for a minute; `fresh` asks again (the group view, on each change).
 */
const membersCache = new Map<string, { at: number; members: Promise<Member[]> }>();
function groupMembers(groupId: string, fresh = false): Promise<Member[]> {
  const hit = membersCache.get(groupId);
  if (hit && !fresh && Date.now() - hit.at < 60_000) return hit.members;
  const members = api<{ members: Member[] }>(`streams/groups/${groupId}`).then((g) => g.members);
  membersCache.set(groupId, { at: Date.now(), members });
  members.catch(() => { if (membersCache.get(groupId)?.members === members) membersCache.delete(groupId); });
  return members;
}

function useGroupMembers(groupId: string, given: Member[] | null, needed: boolean): Member[] {
  const [loaded, setLoaded] = useState<Member[] | null>(null);
  useEffect(() => {
    if (given || !needed || loaded) return;
    let live = true;
    groupMembers(groupId).then((m) => { if (live) setLoaded(m); }, () => { if (live) setLoaded([]); });
    return () => { live = false; };
  }, [groupId, given, needed, loaded]);
  return given ?? loaded ?? [];
}

function PostCard({ post, showGroup, compact, members: given, onChanged, onEdit, openMenu, onOpenSpace }: {
  post: Post; showGroup: boolean; compact: boolean; members: Member[] | null; onChanged: () => Promise<void>; onEdit: () => void; openMenu: (el: HTMLElement, items: { label: string; onClick?: () => void; danger?: boolean }[]) => void;
  onOpenSpace: (kind: Activity["kind"]) => void;
}) {
  const toast = useToast();
  const [comment, setComment] = useState("");
  const [mentions, setMentions] = useState<string[]>([]);
  const [showComments, setShowComments] = useState(post.comments.length > 0 && post.comments.length <= 3);
  const [open, setOpen] = useState(false);
  const [addingPoll, setAddingPoll] = useState(false);
  // In "My Streams" posts come from several groups: comments mention people of the post's own group.
  const members = useGroupMembers(post.groupId, given, showComments);
  const fail = useCallback((e: unknown) => toast({ text: errText(e), kind: "error" }), [toast]);
  const items = useMemo(() => [
    ...(post.canModerate ? [{ label: post.pinned ? tr("Unpin post") : tr("Pin to top"), onClick: () => void api(`streams/posts/${post.id}/pin`, { body: { pinned: !post.pinned } }).then(onChanged, fail) }] : []),
    ...(post.mine && !post.activity ? [{ label: tr("Edit post"), onClick: onEdit }] : []),
    ...((post.mine || post.canModerate) && !post.poll && !post.activity ? [{ label: tr("Add poll"), onClick: () => setAddingPoll(true) }] : []),
    ...(post.mine || post.canModerate ? [{ label: tr("Delete post"), danger: true, onClick: async () => { if (await askConfirm(tr("Delete this post?"), { ok: "Delete post", danger: true })) void api(`streams/posts/${post.id}`, { method: "DELETE" }).then(onChanged, fail); } }] : []),
  ], [post, onChanged, onEdit, fail]);
  // "in {group}", split around the group name so the name keeps its colour.
  const inGroup = tr("in {group}").split("{group}");
  const [sending, setSending] = useState(false);
  const send = async () => {
    if (!comment.trim() || sending) return;
    setSending(true);
    try { await api(`streams/posts/${post.id}/comments`, { body: { text: comment, mentions } }); setComment(""); setMentions([]); setShowComments(true); await onChanged(); }
    catch (e) { toast({ text: errText(e), kind: "error" }); }
    finally { setSending(false); }
  };
  return (
    <article className={`post-card${open ? " open" : ""}`} onClick={(e) => { if (!open && compact && !(e.target as HTMLElement).closest("a,button,textarea,input")) setOpen(true); }}>
      <div className="row">
        <div className="initials">{initials(post.authorName)}</div>
        <div style={{ flex: 1, minWidth: 0 }}>
          <div><strong>{post.authorName ?? tr("Former member")}</strong>{showGroup && <span className="muted"> {inGroup[0]}<span style={{ color: post.groupColor }}>{post.groupName}</span>{inGroup[1]}</span>}</div>
          <div className="muted" style={{ fontSize: 11 }}>{ago(post.createdAt)}{post.editedAt && ` · ${tr("edited")}`}{post.pinned && <> · <Pin size={12} strokeWidth={1.6} /> {tr("pinned")}</>}</div>
        </div>
        {/* Compact view: the whole card opens on click; for the keyboard, a button of its own (the card holds other controls). */}
        {compact && !open && <button className="icon-btn sm" aria-expanded={false} title={tr("Open post by {name}", { name: post.authorName ?? tr("Former member") })} aria-label={tr("Open post by {name}", { name: post.authorName ?? tr("Former member") })} onClick={() => setOpen(true)}><ChevronDown {...I} /></button>}
        {items.length > 0 && <button className="icon-btn sm" title={tr("Post options")} onClick={(e) => openMenu(e.currentTarget, items)}><MoreHorizontal {...I} /></button>}
      </div>
      {post.activity && <ActivityLine activity={post.activity} who={post.authorName ?? tr("Former member")} onOpen={onOpenSpace} />}
      {post.text && <div className="post-body" dangerouslySetInnerHTML={{ __html: post.html }} />}
      {post.sharedEmail && <SharedEmailCard email={post.sharedEmail} />}
      {post.poll && <PollCard key={post.poll.id} poll={post.poll} canClose={post.poll.mineToClose || post.mine || post.canModerate} onChanged={onChanged} />}
      {(post.files ?? []).length > 0 && <div className="post-files">{post.files!.map((f) => {
        const href = `/api/streams/posts/${post.id}/files/${f.id}`;
        const image = /^image\/(png|jpe?g|gif|webp)$/i.test(f.contentType) && f.scanStatus !== "infected";
        return f.scanStatus === "infected"
          ? <span key={f.id} className="tag-pill" title={tr("A virus was found in this file")}>{f.filename} · {tr("virus detected")}</span>
          : image
            ? <a key={f.id} href={href} target="_blank" rel="noopener noreferrer" title={f.filename}><img src={href} alt={f.filename} className="post-image" /></a>
            : <a key={f.id} className="tag-pill" href={`${href}?download=1`} title={tr("Download")}><Paperclip size={12} strokeWidth={1.6} /> {f.filename} · {formatSize(f.sizeBytes)}</a>;
      })}</div>}
      <div className="row post-actions">
        <button className={`btn btn-ghost${post.likedByMe ? " liked" : ""}`} title={post.likes.join(", ") || tr("Like")} onClick={() => void api(`streams/posts/${post.id}/like`, { method: "POST" }).then(onChanged, fail)}>
          <Heart size={17} strokeWidth={1.6} fill={post.likedByMe ? "currentColor" : "none"} />{post.likes.length || ""} {tr("Like")}
        </button>
        <button className="btn btn-ghost" onClick={() => { setOpen(true); setShowComments(!showComments); }}><MessageCircle size={17} strokeWidth={1.6} />{post.comments.length || ""} {tr("Comment")}</button>
      </div>
      {showComments && (
        <div className="comments">
          {post.comments.map((c) => (
            <div key={c.id} className="comment">
              <div className="initials sm">{initials(c.authorName)}</div>
              <div style={{ flex: 1, minWidth: 0 }}>
                <div><strong>{c.authorName ?? tr("Former member")}</strong> <span className="muted" style={{ fontSize: 11 }}>{ago(c.createdAt)}</span></div>
                <div className="post-body" dangerouslySetInnerHTML={{ __html: c.html }} />
              </div>
              {(c.mine || post.canModerate) && <button className="icon-btn sm" title={tr("Delete comment")} onClick={async () => { if (await askConfirm(tr("Delete this comment?"), { ok: "Delete comment", danger: true })) void api(`streams/comments/${c.id}`, { method: "DELETE" }).then(onChanged, fail); }}><X size={15} /></button>}
            </div>
          ))}
          <div className="row" style={{ alignItems: "flex-start" }}>
            <div style={{ flex: 1 }}><MentionInput value={comment} onChange={setComment} members={members} onMentions={setMentions} placeholder={tr("Write a comment")} rows={1} onSubmit={() => void send()} /></div>
            <button className="btn" disabled={!comment.trim()} onClick={() => void send()}><Send size={15} strokeWidth={1.6} /></button>
          </div>
        </div>
      )}
      {addingPoll && <AddPollDialog postId={post.id} onClose={() => setAddingPoll(false)} onAdded={() => { setAddingPoll(false); void onChanged(); }} />}
    </article>
  );
}

function PostByEmail({ group, onClose, onChanged }: { group: Group; onClose: () => void; onChanged: () => Promise<void> }) {
  const toast = useToast();
  const [busy, setBusy] = useState(false);
  const mod = group.role === "moderator";
  const set = async (on: boolean) => {
    setBusy(true);
    try { await api(`streams/groups/${group.id}/post-by-email`, { method: "PUT", body: { on } }); await onChanged(); }
    catch (e) { toast({ text: errText(e), kind: "error" }); }
    finally { setBusy(false); }
  };
  return (
    <Modal title={tr("Post to {name} by email", { name: group.name })} onClose={onClose}>
      <div style={{ display: "grid", gap: 10, maxWidth: 460 }}>
        {group.postAddress ? <>
          <p style={{ margin: 0 }}>{tr("Send an email to this address from your own mailbox and it becomes your post in this group. The subject is its first line; attachments become its files; quoted replies and your signature are left out.")}</p>
          <div className="row"><input className="input" readOnly value={group.postAddress} onFocus={(e) => e.target.select()} aria-label={tr("Posting address")} />
            <button className="btn" onClick={() => void navigator.clipboard.writeText(group.postAddress!).then(() => toast({ text: tr("Address copied") }), () => toast({ text: tr("Couldn't copy; select the address and copy it"), kind: "error" }))}><Copy size={15} strokeWidth={1.6} />{tr("Copy")}</button></div>
          <p className="muted" style={{ margin: 0, fontSize: 12 }}>{tr("Only members of the group can post this way; mail from anyone else is refused.")}</p>
          {mod && <div className="row" style={{ justifyContent: "flex-end" }}>
            <button className="btn" disabled={busy} onClick={async () => { if (await askConfirm(tr("Make a new address? The current one stops working."), { ok: "New address", danger: true })) void set(true); }}>{tr("New address")}</button>
            <button className="btn btn-danger" disabled={busy} onClick={async () => { if (await askConfirm(tr("Turn off posting by email? Mail sent to the address is refused."), { ok: tr("Turn off"), danger: true })) void set(false); }}>{tr("Turn off")}</button>
          </div>}
        </> : <>
          <p style={{ margin: 0 }}>{mod ? tr("Give this group an email address: members can then post by sending an email to it, with attachments as the post's files.") : tr("Posting by email is off for this group. A moderator can turn it on.")}</p>
          {mod && <div className="row" style={{ justifyContent: "flex-end" }}><button className="btn btn-primary" disabled={busy} onClick={() => void set(true)}>{tr("Turn on")}</button></div>}
        </>}
      </div>
    </Modal>
  );
}

function CreateGroup({ onClose, onCreated }: { onClose: () => void; onCreated: (id: string) => void }) {
  const toast = useToast();
  const [name, setName] = useState("");
  const [description, setDescription] = useState("");
  const [q, setQ] = useState("");
  const [people, setPeople] = useState<{ id: string; displayName: string; email: string }[]>([]);
  const [picked, setPicked] = useState<{ id: string; displayName: string; email: string }[]>([]);
  const [busy, setBusy] = useState(false);
  useEffect(() => { const t = setTimeout(() => void api<typeof people>(`streams/org-users?q=${encodeURIComponent(q)}`).then(setPeople, () => setPeople([])), 150); return () => clearTimeout(t); }, [q]);
  return (
    <Modal title={tr("New group")} onClose={onClose} dirty={!busy && Boolean(name.trim() || description.trim() || picked.length)}>
      <form style={{ display: "grid", gap: 10 }} onSubmit={async (e) => {
        e.preventDefault();
        if (busy) return;
        setBusy(true);
        try {
          const r = await api<{ group: { id: string }; missing: string[] }>("streams/groups", { body: { name, description, memberEmails: picked.map((p) => p.email) } });
          if (r.missing.length) toast({ text: tr("Not added (not in your organization): {emails}", { emails: r.missing.join(", ") }) });
          onCreated(r.group.id);
        } catch (err) { toast({ text: errText(err), kind: "error" }); }
        finally { setBusy(false); }
      }}>
        <input className="input" placeholder={tr("Group name")} required value={name} onChange={(e) => setName(e.target.value)} autoFocus />
        <input className="input" placeholder={tr("Description (optional)")} value={description} onChange={(e) => setDescription(e.target.value)} />
        <div className="muted" style={{ fontSize: 11.5 }}>{tr("Members (people in your organization)")}</div>
        <div className="row" style={{ flexWrap: "wrap" }}>{picked.map((p) => <span key={p.id} className="tag-pill">{p.displayName} <button type="button" className="btn btn-ghost" style={{ padding: 0 }} aria-label={tr("Remove")} onClick={() => setPicked(picked.filter((x) => x.id !== p.id))}><X size={12} /></button></span>)}</div>
        <input className="input" placeholder={tr("Search people")} value={q} onChange={(e) => setQ(e.target.value)} />
        <div style={{ maxHeight: 180, overflowY: "auto" }}>
          {people.filter((p) => !picked.some((x) => x.id === p.id)).map((p) => (
            <button type="button" key={p.id} className="navitem" onClick={() => setPicked([...picked, p])}><UserPlus size={16} strokeWidth={1.6} />{p.displayName} <span className="muted">{p.email}</span></button>
          ))}
        </div>
        <div className="muted" style={{ fontSize: 11 }}>{tr("You will be the group moderator.")}</div>
        <div className="row" style={{ justifyContent: "flex-end" }}><button type="button" className="btn" onClick={onClose}>{tr("Cancel")}</button><button className="btn btn-primary" disabled={busy || !name.trim()}>{busy ? tr("Creating…") : tr("Create group")}</button></div>
      </form>
    </Modal>
  );
}

function ManageMembers({ group, members, onClose, onChanged }: { group: Group; members: Member[]; onClose: () => void; onChanged: () => Promise<void> }) {
  const toast = useToast();
  const [email, setEmail] = useState("");
  const mod = group.role === "moderator";
  const [busy, setBusy] = useState(false);
  const run = async (fn: () => Promise<unknown>) => { if (busy) return; setBusy(true); try { await fn(); await onChanged(); } catch (e) { toast({ text: errText(e), kind: "error" }); } finally { setBusy(false); } };
  return (
    <Modal title={tr("Members of {name}", { name: group.name })} onClose={onClose}>
      <div style={{ display: "grid", gap: 4, maxHeight: 360, overflowY: "auto" }}>
        {members.map((m) => (
          <div key={m.userId} className="row" style={{ justifyContent: "space-between", padding: "4px 0" }}>
            <div className="row" style={{ minWidth: 0 }}><div className="initials sm">{initials(m.displayName)}</div><div className="ellipsis">{m.displayName} <span className="muted">{m.email}</span></div></div>
            <div className="row">
              <span className="muted" style={{ fontSize: 11 }}>{m.role === "moderator" ? tr("Moderator") : tr("Member")}</span>
              {mod && m.role === "member" && <button className="btn btn-ghost" onClick={() => void run(() => api(`streams/groups/${group.id}/members`, { body: { emails: [m.email], role: "moderator" } }))}>{tr("Make moderator")}</button>}
              {mod && <button className="icon-btn sm" title={tr("Remove from group")} disabled={busy} onClick={async () => { if (await askConfirm(tr("Remove {person} from {group}?", { person: m.displayName, group: group.name }), { ok: "Remove", danger: true })) void run(() => api(`streams/groups/${group.id}/members/${m.userId}`, { method: "DELETE" })); }}><X size={15} /></button>}
            </div>
          </div>
        ))}
      </div>
      {mod && (
        <form className="row" onSubmit={(e) => { e.preventDefault(); void run(async () => { const r = await api<{ added: number; missing: string[] }>(`streams/groups/${group.id}/members`, { body: { emails: email.split(/[,\s]+/).filter(Boolean) } }); setEmail(""); if (r.missing.length) toast({ text: tr("Not in your organization: {emails}", { emails: r.missing.join(", ") }) }); }); }}>
          <input className="input" placeholder={tr("Add people by email")} value={email} onChange={(e) => setEmail(e.target.value)} />
          <button className="btn btn-primary" disabled={busy || !email.trim()}>{tr("Add")}</button>
        </form>
      )}
    </Modal>
  );
}

function EditPost({ post, members: given, onClose, onSaved }: { post: Post; members: Member[] | null; onClose: () => void; onSaved: () => void }) {
  const toast = useToast();
  const [text, setText] = useState(post.text);
  const members = useGroupMembers(post.groupId, given, true);
  /** People mentioned by the post as it was, once its group's members are known. */
  const original = members.filter((m) => post.text.includes(`@${m.displayName}`)).map((m) => m.userId);
  /** People picked while editing. The post's own mentions are added when saving (its members may load after typing starts). */
  const [added, setAdded] = useState<string[]>([]);
  const stillIn = (id: string) => { const m = members.find((x) => x.userId === id); return !m || text.includes(`@${m.displayName}`); };
  const mentions = [...new Set([...original, ...added])].filter(stillIn);
  const [busy, setBusy] = useState(false);
  return (
    <Modal title={tr("Edit post")} onClose={onClose} dirty={text !== post.text && !busy}>
      <MentionInput value={text} onChange={setText} members={members} onMentions={(ids) => setAdded((cur) => [...new Set([...cur, ...ids])])} placeholder="" rows={5} />
      <div className="row" style={{ justifyContent: "flex-end" }}>
        <button className="btn" onClick={onClose}>{tr("Cancel")}</button>
        <button className="btn btn-primary" disabled={busy} onClick={async () => { if (busy) return; setBusy(true); try { await api(`streams/posts/${post.id}`, { method: "PATCH", body: { text, mentions } }); onSaved(); } catch (e) { toast({ text: errText(e), kind: "error" }); } finally { setBusy(false); } }}>{busy ? tr("Saving…") : tr("Save")}</button>
      </div>
    </Modal>
  );
}

/** Reader integration: share an email into a Streams group. */
export function ShareToStreams({ mailboxId, messageId, subject, onClose }: { mailboxId: string; messageId: string; subject: string; onClose: () => void }) {
  const toast = useToast();
  const [groups, setGroups] = useState<Group[]>([]);
  const [groupId, setGroupId] = useState("");
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  useEffect(() => { api<Group[]>("streams/groups").then((g) => { setGroups(g); setGroupId(g[0]?.id ?? ""); }, (e: Error) => toast({ text: e.message, kind: "error" })); }, [toast]);
  return (
    <Modal title={tr("Share to Streams")} onClose={onClose}>
      {groups.length === 0 ? <div className="muted">{tr("You are not in any Streams group yet. Create one in Streams first.")}</div> : (
        <form style={{ display: "grid", gap: 10 }} onSubmit={async (e) => {
          e.preventDefault();
          if (busy) return;
          setBusy(true);
          try { await api("streams/posts", { body: { groupId, text, mentions: [], share: { mailboxId, messageId } } }); toast({ text: tr("Shared to Streams") }); onClose(); }
          catch (err) { toast({ text: errText(err), kind: "error" }); }
          finally { setBusy(false); }
        }}>
          <div className="banner"><Mail size={16} strokeWidth={1.6} />{subject || tr("(no subject)")}</div>
          <select className="input" value={groupId} onChange={(e) => setGroupId(e.target.value)}>{groups.map((g) => <option key={g.id} value={g.id}>{g.name}</option>)}</select>
          <textarea className="input" rows={3} placeholder={tr("Add a note for the group (optional)")} value={text} onChange={(e) => setText(e.target.value)} />
          <div className="muted" style={{ fontSize: 11 }}>{tr("Group members will see a copy of this email. Remote images stay blocked.")}</div>
          <div className="row" style={{ justifyContent: "flex-end" }}><button type="button" className="btn" onClick={onClose}>{tr("Cancel")}</button><button className="btn btn-primary" disabled={busy}>{busy ? tr("Sharing now…") : tr("Share")}</button></div>
        </form>
      )}
    </Modal>
  );
}

"use client";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Copy, Heart, LayoutList, Mail, MessageCircle, MoreHorizontal, Paperclip, Pin, Plus, Rows3, Send, Settings2, UserPlus, Users, X } from "lucide-react";
import { api, ApiError } from "../api";
import { Modal, useMenu, useToast } from "../mail/ui";
import { dayKey, fmt as fmtDate } from "../time";
import { askConfirm, askPrompt, errText } from "./dialogs";

interface Group { id: string; name: string; description: string; color: string; role: "moderator" | "member"; memberCount: number; unread: number; postAddress: string | null }
interface Member { userId: string; displayName: string; email: string; role: "moderator" | "member" }
interface Comment { id: string; text: string; html: string; authorName: string | null; createdAt: string; mine: boolean }
interface Post {
  id: string; groupId: string; text: string; html: string; pinned: boolean; createdAt: string; editedAt: string | null; authorName: string | null; authorEmail: string | null;
  groupName: string; groupColor: string; canModerate: boolean; mine: boolean; likes: string[]; likedByMe: boolean; comments: Comment[];
  sharedEmail: { subject: string; from: string; date: string; html: string; snippet: string } | null;
  files?: PostFile[];
}
interface PostFile { id: string; filename: string; contentType: string; sizeBytes: number; scanStatus?: string }
const MAX_FILE = 25 * 1024 * 1024;
const fileSize = (n: number) => (n < 1024 ? `${n} B` : n < 1048576 ? `${Math.round(n / 1024)} KB` : `${(n / 1048576).toFixed(1)} MB`);
const I = { size: 18, strokeWidth: 1.6 } as const;
const initials = (n: string | null) => (n ?? "?").split(/\s+/).map((w) => w[0]).join("").slice(0, 2).toUpperCase();
const ago = (iso: string) => {
  const s = (Date.now() - new Date(iso).getTime()) / 1000;
  if (s < 60) return "just now";
  if (s < 3600) return `${Math.floor(s / 60)} min ago`;
  if (s < 86400) return `${Math.floor(s / 3600)} h ago`;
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
      <div className="row"><Mail size={16} strokeWidth={1.6} /><strong className="ellipsis">{email.subject || "(no subject)"}</strong></div>
      <div className="muted" style={{ fontSize: 11 }}>From {email.from} · {fmtDate(email.date)}</div>
      {open
        ? <iframe title="Shared email" className="bodyframe" sandbox="allow-same-origin allow-popups allow-popups-to-escape-sandbox" srcDoc={doc} style={{ height: h }}
            onLoad={(e) => setH(Math.min(800, (e.currentTarget.contentDocument?.documentElement.scrollHeight ?? 120) + 8))} />
        : <div className="muted" style={{ fontSize: 11.5 }}>{email.snippet}</div>}
      <button className="btn btn-ghost" style={{ justifySelf: "start", padding: "2px 0" }} onClick={() => setOpen(!open)}>{open ? "Hide email" : "Show full email"}</button>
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
  const [mentions, setMentions] = useState<string[]>([]);
  const [postGroup, setPostGroup] = useState<string>("");
  const [emailing, setEmailing] = useState(false);
  // Compact view: each post as a short summary (two lines, small pictures); click one to open it in full.
  const [compact, setCompact] = useState(() => typeof window !== "undefined" && localStorage.getItem("rm.streams.compact") === "1");
  const toggleCompact = () => setCompact((c) => { localStorage.setItem("rm.streams.compact", c ? "0" : "1"); return !c; });
  const viewToggle = <button className="icon-btn" title={compact ? "Show posts in full" : "Compact view"} aria-pressed={compact} onClick={toggleCompact}>{compact ? <LayoutList {...I} /> : <Rows3 {...I} />}</button>;
  const [creating, setCreating] = useState(false);
  const [managing, setManaging] = useState(false);
  const [editing, setEditing] = useState<Post | null>(null);
  const group = groups.find((g) => g.id === groupId) ?? null;
  const [meId, setMeId] = useState("");
  useEffect(() => { api<{ user: { id: string } }>("me").then((r) => setMeId(r.user.id), () => undefined); }, []);

  const loadGroups = useCallback(() => api<Group[]>("streams/groups").then(setGroups, (e: Error) => toast({ text: e.message, kind: "error" })), [toast]);
  // Each load gets a number: an answer for a group that is no longer shown (switching quickly) is dropped.
  const feedVersion = useRef(0);
  const loadFeed = useCallback(async (more = false) => {
    const qs = new URLSearchParams({ ...(groupId ? { groupId } : {}), ...(more && nextBefore ? { before: nextBefore } : {}) });
    const version = more ? feedVersion.current : ++feedVersion.current;
    try {
      const r = await api<{ posts: Post[]; nextBefore: string | null }>(`streams/feed?${qs}`);
      if (version !== feedVersion.current) return;
      setPosts((cur) => (more ? [...cur, ...r.posts] : r.posts));
      setNextBefore(r.nextBefore);
    } catch (e) { toast({ text: (e as Error).message, kind: "error" }); if (groupId) setGroupId(null); }
  }, [groupId, nextBefore, toast]);

  useEffect(() => { if (focusGroupId) setGroupId(focusGroupId); }, [focusGroupId]);
  useEffect(() => { void loadGroups(); }, [loadGroups, tick]);
  useEffect(() => { setPosts([]); setNextBefore(null); }, [groupId]); // another group's posts never show under this one
  useEffect(() => { void loadFeed(false); }, [groupId, tick]); // eslint-disable-line react-hooks/exhaustive-deps
  const target = groupId ?? postGroup;
  useEffect(() => {
    if (!target) { setMembers([]); return; }
    api<{ members: Member[] }>(`streams/groups/${target}`).then((g) => setMembers(g.members), () => setMembers([]));
  }, [target, tick]);
  useEffect(() => {
    if (groupId) void api(`streams/groups/${groupId}/read`, { method: "POST" }).then(() => setGroups((gs) => gs.map((g) => (g.id === groupId ? { ...g, unread: 0 } : g))), () => undefined);
  }, [groupId, tick]);
  useEffect(() => { if (!postGroup && groups[0]) setPostGroup(groups[0].id); }, [groups, postGroup]);

  const [posting, setPosting] = useState(false);
  async function publishPost() {
    if ((!draft.trim() && !pending.length) || !target || posting) return;
    setPosting(true);
    try {
      const post = await api<{ id: string }>("streams/posts", { body: { groupId: target, text: draft, mentions, withFiles: pending.length > 0 } });
      const failed: string[] = [];
      for (const f of pending) {
        const form = new FormData(); form.append("file", f);
        await api(`streams/posts/${post.id}/files`, { form }).catch((e: unknown) => { failed.push(`${f.name}: ${e instanceof ApiError ? e.message : String(e)}`); });
      }
      if (failed.length) toast({ text: `Not attached: ${failed.join("; ")}` });
      // Nothing to show: no text and no file made it.
      if (!draft.trim() && failed.length === pending.length) await api(`streams/posts/${post.id}`, { method: "DELETE" }).catch(() => undefined);
      setDraft(""); setMentions([]); setPending([]);
      await loadFeed(false);
    } catch (e) { toast({ text: e instanceof ApiError ? e.message : String(e) }); }
    finally { setPosting(false); }
  }
  const pickFiles = (list: FileList | null) => {
    const files = [...(list ?? [])];
    const big = files.filter((f) => f.size > MAX_FILE);
    if (big.length) toast({ text: `Files are limited to 25 MB: ${big.map((f) => f.name).join(", ")}` });
    setPending((p) => [...p, ...files.filter((f) => f.size <= MAX_FILE)].slice(0, 20));
  };

  return (
    <div className="app-layout">
      <aside className="app-side">
        <button className="btn btn-primary primary" onClick={() => setCreating(true)}><Plus size={17} strokeWidth={1.6} />New Group</button>
        <button className={`navitem${groupId === null ? " active" : ""}`} onClick={() => setGroupId(null)}><span>My Streams</span></button>
        <div className="section-title">Groups</div>
        {groups.map((g) => (
          <button key={g.id} className={`navitem${groupId === g.id ? " active" : ""}${g.unread ? " unread" : ""}`} onClick={() => setGroupId(g.id)}>
            <span className="dot" style={{ background: g.color }} /><span className="ellipsis">{g.name}</span>{g.unread > 0 && <span className="count">{g.unread}</span>}
          </button>
        ))}
        {groups.length === 0 && <div className="muted" style={{ padding: "2px 22px", fontSize: 11.5 }}>Create a group to start collaborating with your team.</div>}
      </aside>
      <div className="app-main">
        <div className="app-toolbar">
          {group ? <span className="dot" style={{ width: 12, height: 12, borderRadius: 6, background: group.color }} /> : <Users {...I} />}
          <h2>{group ? group.name : "My Streams"}</h2>
          {group?.description && <span className="muted ellipsis" style={{ maxWidth: 360 }}>{group.description}</span>}
          {!group && <div className="row" style={{ marginLeft: "auto" }}>{viewToggle}</div>}
          {group && (
            <div className="row" style={{ marginLeft: "auto" }}>
              {viewToggle}
              <button className="btn" onClick={() => setManaging(true)}><Users {...I} />{group.memberCount} {group.memberCount === 1 ? "member" : "members"}</button>
              <button className="icon-btn" title="Group options" onClick={(e) => menu.openAt(e.currentTarget, [
                ...(group.role === "moderator" ? [
                  { label: "Rename group…", onClick: async () => { const name = (await askPrompt("Group name", group.name))?.trim(); if (name) { try { await api(`streams/groups/${group.id}`, { method: "PATCH", body: { name } }); await loadGroups(); } catch (err) { toast({ text: errText(err), kind: "error" }); } } } },
                  { label: "Edit description…", onClick: async () => { const description = await askPrompt("Description", group.description, { required: false }); if (description !== null) { try { await api(`streams/groups/${group.id}`, { method: "PATCH", body: { description } }); await loadGroups(); } catch (err) { toast({ text: errText(err), kind: "error" }); } } } },
                  { label: "Delete group", danger: true, onClick: async () => { if (await askConfirm(`Delete "${group.name}" and all its posts?`)) { try { await api(`streams/groups/${group.id}`, { method: "DELETE" }); setGroupId(null); await loadGroups(); } catch (err) { toast({ text: errText(err), kind: "error" }); } } } },
                ] : []),
                { label: "Post by email…", onClick: () => setEmailing(true) },
                { label: "Leave group", danger: true, onClick: async () => {
                  if (!await askConfirm(`Leave "${group.name}"?`)) return;
                  try { await api(`streams/groups/${group.id}/members/${meId}`, { method: "DELETE" }); setGroupId(null); await loadGroups(); }
                  catch (err) { toast({ text: (err as Error).message, kind: "error" }); }
                } },
              ])}><Settings2 {...I} /></button>
            </div>
          )}
        </div>
        <div className="app-body">
          <div className={`stream-wrap${compact ? " compact" : ""}`}>
            {groups.length > 0 && (
              <div className="post-card composer-card">
                {!groupId && (
                  <select className="input" style={{ width: "auto" }} value={postGroup} onChange={(e) => setPostGroup(e.target.value)} aria-label="Post to group">
                    {groups.map((g) => <option key={g.id} value={g.id}>Post to {g.name}</option>)}
                  </select>
                )}
                <MentionInput value={draft} onChange={setDraft} members={members} onMentions={setMentions} placeholder="Share an update with your team — type @ to mention someone" onSubmit={() => void publishPost()} />
                {pending.length > 0 && <div className="row" style={{ flexWrap: "wrap", gap: 6 }}>{pending.map((f, i) => (
                  <span key={`${f.name}-${i}`} className="tag-pill">{f.name} · {fileSize(f.size)} <button className="icon-btn sm" title="Remove" onClick={() => setPending((p) => p.filter((_, k) => k !== i))}><X size={12} /></button></span>
                ))}</div>}
                <div className="row" style={{ justifyContent: "space-between" }}>
                  <label className="icon-btn sm" title="Attach files (up to 25 MB each)"><Paperclip size={16} strokeWidth={1.6} /><input type="file" multiple hidden onChange={(e) => { pickFiles(e.target.files); e.target.value = ""; }} /></label>
                  <span className="muted" style={{ fontSize: 11 }} title={"**bold**  *italic*  ~~strike~~  `code`\n- list   1. numbered   > quote   # heading\n``` code block ```\n[text](https://link)"}>Ctrl+Enter to post · **bold**, *italic*, `code`, - lists, &gt; quotes</span>
                  <button className="btn btn-primary" disabled={posting || (!draft.trim() && !pending.length)} onClick={() => void publishPost()}><Send size={16} strokeWidth={1.6} />{posting ? "Posting…" : "Post"}</button>
                </div>
              </div>
            )}
            {posts.map((p) => <PostCard key={p.id} post={p} showGroup={!groupId} members={members} onChanged={() => loadFeed(false)} onEdit={() => setEditing(p)} openMenu={menu.openAt} />)}
            {posts.length === 0 && <div className="empty"><Users size={34} strokeWidth={1.4} /><div>{groups.length ? "No posts yet. Start the conversation." : "You are not in any group yet."}</div></div>}
            {nextBefore && <button className="btn" style={{ justifySelf: "center" }} onClick={() => void loadFeed(true)}>Load older posts</button>}
          </div>
        </div>
      </div>
      {creating && <CreateGroup onClose={() => setCreating(false)} onCreated={async (id) => { setCreating(false); await loadGroups(); setGroupId(id); }} />}
      {managing && group && <ManageMembers group={group} members={members} onClose={() => setManaging(false)} onChanged={async () => { await loadGroups(); const g = await api<{ members: Member[] }>(`streams/groups/${group.id}`); setMembers(g.members); }} />}
      {emailing && group && <PostByEmail group={group} onClose={() => setEmailing(false)} onChanged={loadGroups} />}
      {editing && <EditPost post={editing} members={members} onClose={() => setEditing(null)} onSaved={async () => { setEditing(null); await loadFeed(false); }} />}
      {menu.node}
    </div>
  );
}

function PostCard({ post, showGroup, members, onChanged, onEdit, openMenu }: {
  post: Post; showGroup: boolean; members: Member[]; onChanged: () => Promise<void>; onEdit: () => void; openMenu: (el: HTMLElement, items: { label: string; onClick?: () => void; danger?: boolean }[]) => void;
}) {
  const toast = useToast();
  const [comment, setComment] = useState("");
  const [mentions, setMentions] = useState<string[]>([]);
  const [showComments, setShowComments] = useState(post.comments.length > 0 && post.comments.length <= 3);
  const [open, setOpen] = useState(false);
  const fail = useCallback((e: unknown) => toast({ text: errText(e), kind: "error" }), [toast]);
  const items = useMemo(() => [
    ...(post.canModerate ? [{ label: post.pinned ? "Unpin post" : "Pin to top", onClick: () => void api(`streams/posts/${post.id}/pin`, { body: { pinned: !post.pinned } }).then(onChanged, fail) }] : []),
    ...(post.mine ? [{ label: "Edit post", onClick: onEdit }] : []),
    ...(post.mine || post.canModerate ? [{ label: "Delete post", danger: true, onClick: async () => { if (await askConfirm("Delete this post?")) void api(`streams/posts/${post.id}`, { method: "DELETE" }).then(onChanged, fail); } }] : []),
  ], [post, onChanged, onEdit, fail]);
  const [sending, setSending] = useState(false);
  const send = async () => {
    if (!comment.trim() || sending) return;
    setSending(true);
    try { await api(`streams/posts/${post.id}/comments`, { body: { text: comment, mentions } }); setComment(""); setMentions([]); setShowComments(true); await onChanged(); }
    catch (e) { toast({ text: (e as Error).message, kind: "error" }); }
    finally { setSending(false); }
  };
  return (
    <article className={`post-card${open ? " open" : ""}`} onClick={(e) => { if (!open && (e.currentTarget.closest(".compact")) && !(e.target as HTMLElement).closest("a,button,textarea,input")) setOpen(true); }}>
      <div className="row">
        <div className="initials">{initials(post.authorName)}</div>
        <div style={{ flex: 1, minWidth: 0 }}>
          <div><strong>{post.authorName ?? "Former member"}</strong>{showGroup && <span className="muted"> in <span style={{ color: post.groupColor }}>{post.groupName}</span></span>}</div>
          <div className="muted" style={{ fontSize: 11 }}>{ago(post.createdAt)}{post.editedAt && " · edited"}{post.pinned && <> · <Pin size={12} strokeWidth={1.6} /> pinned</>}</div>
        </div>
        {items.length > 0 && <button className="icon-btn sm" title="Post options" onClick={(e) => openMenu(e.currentTarget, items)}><MoreHorizontal {...I} /></button>}
      </div>
      {post.text && <div className="post-body" dangerouslySetInnerHTML={{ __html: post.html }} />}
      {post.sharedEmail && <SharedEmailCard email={post.sharedEmail} />}
      {(post.files ?? []).length > 0 && <div className="post-files">{post.files!.map((f) => {
        const href = `/api/streams/posts/${post.id}/files/${f.id}`;
        const image = /^image\/(png|jpe?g|gif|webp)$/i.test(f.contentType) && f.scanStatus !== "infected";
        return f.scanStatus === "infected"
          ? <span key={f.id} className="tag-pill" title="A virus was found in this file">{f.filename} · virus detected</span>
          : image
            ? <a key={f.id} href={href} target="_blank" rel="noopener noreferrer" title={f.filename}><img src={href} alt={f.filename} className="post-image" /></a>
            : <a key={f.id} className="tag-pill" href={`${href}?download=1`} title="Download"><Paperclip size={12} strokeWidth={1.6} /> {f.filename} · {fileSize(f.sizeBytes)}</a>;
      })}</div>}
      <div className="row post-actions">
        <button className={`btn btn-ghost${post.likedByMe ? " liked" : ""}`} title={post.likes.join(", ") || "Like"} onClick={() => void api(`streams/posts/${post.id}/like`, { method: "POST" }).then(onChanged, fail)}>
          <Heart size={17} strokeWidth={1.6} fill={post.likedByMe ? "currentColor" : "none"} />{post.likes.length || ""} Like
        </button>
        <button className="btn btn-ghost" onClick={() => { setOpen(true); setShowComments(!showComments); }}><MessageCircle size={17} strokeWidth={1.6} />{post.comments.length || ""} Comment</button>
      </div>
      {showComments && (
        <div className="comments">
          {post.comments.map((c) => (
            <div key={c.id} className="comment">
              <div className="initials sm">{initials(c.authorName)}</div>
              <div style={{ flex: 1, minWidth: 0 }}>
                <div><strong>{c.authorName ?? "Former member"}</strong> <span className="muted" style={{ fontSize: 11 }}>{ago(c.createdAt)}</span></div>
                <div className="post-body" dangerouslySetInnerHTML={{ __html: c.html }} />
              </div>
              {(c.mine || post.canModerate) && <button className="icon-btn sm" title="Delete comment" onClick={async () => { if (await askConfirm("Delete this comment?")) void api(`streams/comments/${c.id}`, { method: "DELETE" }).then(onChanged, fail); }}><X size={15} /></button>}
            </div>
          ))}
          <div className="row" style={{ alignItems: "flex-start" }}>
            <div style={{ flex: 1 }}><MentionInput value={comment} onChange={setComment} members={members.length ? members : []} onMentions={setMentions} placeholder="Write a comment" rows={1} onSubmit={() => void send()} /></div>
            <button className="btn" disabled={!comment.trim()} onClick={() => void send()}><Send size={15} strokeWidth={1.6} /></button>
          </div>
        </div>
      )}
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
    catch (e) { toast({ text: (e as Error).message, kind: "error" }); }
    finally { setBusy(false); }
  };
  return (
    <Modal title={`Post to ${group.name} by email`} onClose={onClose}>
      <div style={{ display: "grid", gap: 10, maxWidth: 460 }}>
        {group.postAddress ? <>
          <p style={{ margin: 0 }}>Send an email to this address from your own mailbox and it becomes your post in this group. The subject is its first line; attachments become its files; quoted replies and your signature are left out.</p>
          <div className="row"><input className="input" readOnly value={group.postAddress} onFocus={(e) => e.target.select()} aria-label="Posting address" />
            <button className="btn" onClick={() => void navigator.clipboard.writeText(group.postAddress!).then(() => toast({ text: "Address copied" }), () => toast({ text: "Couldn't copy; select the address and copy it" }))}><Copy size={15} strokeWidth={1.6} />Copy</button></div>
          <p className="muted" style={{ margin: 0, fontSize: 12 }}>Only members of the group can post this way; mail from anyone else is refused.</p>
          {mod && <div className="row" style={{ justifyContent: "flex-end" }}>
            <button className="btn" disabled={busy} onClick={async () => { if (await askConfirm("Make a new address? The current one stops working.")) void set(true); }}>New address</button>
            <button className="btn btn-danger" disabled={busy} onClick={async () => { if (await askConfirm("Turn off posting by email? Mail sent to the address is refused.", { ok: "Turn off", danger: true })) void set(false); }}>Turn off</button>
          </div>}
        </> : <>
          <p style={{ margin: 0 }}>{mod ? "Give this group an email address: members can then post by sending an email to it, with attachments as the post's files." : "Posting by email is off for this group. A moderator can turn it on."}</p>
          {mod && <div className="row" style={{ justifyContent: "flex-end" }}><button className="btn btn-primary" disabled={busy} onClick={() => void set(true)}>Turn on</button></div>}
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
    <Modal title="New group" onClose={onClose}>
      <form style={{ display: "grid", gap: 10 }} onSubmit={async (e) => {
        e.preventDefault();
        if (busy) return;
        setBusy(true);
        try {
          const r = await api<{ group: { id: string }; missing: string[] }>("streams/groups", { body: { name, description, memberEmails: picked.map((p) => p.email) } });
          if (r.missing.length) toast({ text: `Not added (not in your organization): ${r.missing.join(", ")}` });
          onCreated(r.group.id);
        } catch (err) { toast({ text: (err as Error).message, kind: "error" }); }
        finally { setBusy(false); }
      }}>
        <input className="input" placeholder="Group name" required value={name} onChange={(e) => setName(e.target.value)} autoFocus />
        <input className="input" placeholder="Description (optional)" value={description} onChange={(e) => setDescription(e.target.value)} />
        <div className="muted" style={{ fontSize: 11.5 }}>Members (people in your organization)</div>
        <div className="row" style={{ flexWrap: "wrap" }}>{picked.map((p) => <span key={p.id} className="tag-pill">{p.displayName} <button type="button" className="btn btn-ghost" style={{ padding: 0 }} onClick={() => setPicked(picked.filter((x) => x.id !== p.id))}><X size={12} /></button></span>)}</div>
        <input className="input" placeholder="Search people" value={q} onChange={(e) => setQ(e.target.value)} />
        <div style={{ maxHeight: 180, overflowY: "auto" }}>
          {people.filter((p) => !picked.some((x) => x.id === p.id)).map((p) => (
            <button type="button" key={p.id} className="navitem" onClick={() => setPicked([...picked, p])}><UserPlus size={16} strokeWidth={1.6} />{p.displayName} <span className="muted">{p.email}</span></button>
          ))}
        </div>
        <div className="muted" style={{ fontSize: 11 }}>You will be the group moderator.</div>
        <div className="row" style={{ justifyContent: "flex-end" }}><button type="button" className="btn" onClick={onClose}>Cancel</button><button className="btn btn-primary" disabled={busy || !name.trim()}>{busy ? "Creating…" : "Create group"}</button></div>
      </form>
    </Modal>
  );
}

function ManageMembers({ group, members, onClose, onChanged }: { group: Group; members: Member[]; onClose: () => void; onChanged: () => Promise<void> }) {
  const toast = useToast();
  const [email, setEmail] = useState("");
  const mod = group.role === "moderator";
  const [busy, setBusy] = useState(false);
  const run = async (fn: () => Promise<unknown>) => { if (busy) return; setBusy(true); try { await fn(); await onChanged(); } catch (e) { toast({ text: (e as Error).message, kind: "error" }); } finally { setBusy(false); } };
  return (
    <Modal title={`Members of ${group.name}`} onClose={onClose}>
      <div style={{ display: "grid", gap: 4, maxHeight: 360, overflowY: "auto" }}>
        {members.map((m) => (
          <div key={m.userId} className="row" style={{ justifyContent: "space-between", padding: "4px 0" }}>
            <div className="row" style={{ minWidth: 0 }}><div className="initials sm">{initials(m.displayName)}</div><div className="ellipsis">{m.displayName} <span className="muted">{m.email}</span></div></div>
            <div className="row">
              <span className="muted" style={{ fontSize: 11 }}>{m.role === "moderator" ? "Moderator" : "Member"}</span>
              {mod && m.role === "member" && <button className="btn btn-ghost" onClick={() => void run(() => api(`streams/groups/${group.id}/members`, { body: { emails: [m.email], role: "moderator" } }))}>Make moderator</button>}
              {mod && <button className="icon-btn sm" title="Remove from group" disabled={busy} onClick={async () => { if (await askConfirm(`Remove ${m.displayName} from ${group.name}?`)) void run(() => api(`streams/groups/${group.id}/members/${m.userId}`, { method: "DELETE" })); }}><X size={15} /></button>}
            </div>
          </div>
        ))}
      </div>
      {mod && (
        <form className="row" onSubmit={(e) => { e.preventDefault(); void run(async () => { const r = await api<{ added: number; missing: string[] }>(`streams/groups/${group.id}/members`, { body: { emails: email.split(/[,\s]+/).filter(Boolean) } }); setEmail(""); if (r.missing.length) toast({ text: `Not in your organization: ${r.missing.join(", ")}` }); }); }}>
          <input className="input" placeholder="Add people by email" value={email} onChange={(e) => setEmail(e.target.value)} />
          <button className="btn btn-primary" disabled={busy || !email.trim()}>Add</button>
        </form>
      )}
    </Modal>
  );
}

function EditPost({ post, members, onClose, onSaved }: { post: Post; members: Member[]; onClose: () => void; onSaved: () => void }) {
  const toast = useToast();
  const [text, setText] = useState(post.text);
  const [mentions, setMentions] = useState<string[]>(members.filter((m) => post.text.includes(`@${m.displayName}`)).map((m) => m.userId));
  const [busy, setBusy] = useState(false);
  return (
    <Modal title="Edit post" onClose={onClose}>
      <MentionInput value={text} onChange={setText} members={members} onMentions={(ids) => setMentions((cur) => [...new Set([...cur.filter((id) => text.includes(`@${members.find((m) => m.userId === id)?.displayName}`)), ...ids])])} placeholder="" rows={5} />
      <div className="row" style={{ justifyContent: "flex-end" }}>
        <button className="btn" onClick={onClose}>Cancel</button>
        <button className="btn btn-primary" disabled={busy} onClick={async () => { if (busy) return; setBusy(true); try { await api(`streams/posts/${post.id}`, { method: "PATCH", body: { text, mentions } }); onSaved(); } catch (e) { toast({ text: (e as Error).message, kind: "error" }); } finally { setBusy(false); } }}>{busy ? "Saving…" : "Save"}</button>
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
    <Modal title="Share to Streams" onClose={onClose}>
      {groups.length === 0 ? <div className="muted">You are not in any Streams group yet. Create one in Streams first.</div> : (
        <form style={{ display: "grid", gap: 10 }} onSubmit={async (e) => {
          e.preventDefault();
          if (busy) return;
          setBusy(true);
          try { await api("streams/posts", { body: { groupId, text, mentions: [], share: { mailboxId, messageId } } }); toast({ text: "Shared to Streams" }); onClose(); }
          catch (err) { toast({ text: (err as Error).message, kind: "error" }); }
          finally { setBusy(false); }
        }}>
          <div className="banner"><Mail size={16} strokeWidth={1.6} />{subject || "(no subject)"}</div>
          <select className="input" value={groupId} onChange={(e) => setGroupId(e.target.value)}>{groups.map((g) => <option key={g.id} value={g.id}>{g.name}</option>)}</select>
          <textarea className="input" rows={3} placeholder="Add a note for the group (optional)" value={text} onChange={(e) => setText(e.target.value)} />
          <div className="muted" style={{ fontSize: 11 }}>Group members will see a copy of this email. Remote images stay blocked.</div>
          <div className="row" style={{ justifyContent: "flex-end" }}><button type="button" className="btn" onClick={onClose}>Cancel</button><button className="btn btn-primary" disabled={busy}>{busy ? "Sharing…" : "Share"}</button></div>
        </form>
      )}
    </Modal>
  );
}

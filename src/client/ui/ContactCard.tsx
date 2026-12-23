"use client";
/** A small card about a person named in a message header: who they are, and what can be done with their address. */
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Ban, BookUser, Copy, Mail, MessageSquare, Search, UserPlus } from "lucide-react";
import { api } from "../api";
import { askConfirm, errText } from "../apps/dialogs";
import { openChat } from "../chat/store";
import type { Person } from "../chat/types";
import { t as tr } from "../i18n";
import { useToast } from "../mail/ui";
import { popoverPosition, usePopoverRelayout } from "./EmojiPicker";
import { initials } from "./quick-reply";

const WIDTH = 300;
const I = { size: 16, strokeWidth: 1.6 } as const;

/** What the card can offer besides looking things up (the pop-out message window has no composer or search). */
export interface ContactActions {
  compose?: (to: string) => void;
  search?: (query: string) => void;
  /** The chat panel is on the page. */
  chat?: boolean;
}

type Contact = {
  id: string; firstName: string; lastName: string; displayName: string; emails: string[]; phones: string[]; company: string | null; jobTitle: string | null;
  address: string | null; birthday: string | null; notes: string | null; groups: string[]; favorite: boolean;
};
type Target = { address: string; name?: string; self?: boolean };
type CardState = Target & { anchor: HTMLElement; hover: boolean };

/** A search for mail from an address, in the search box's syntax. */
export const fromQuery = (address: string) => `from:${/[\s"]/.test(address) ? `"${address.replace(/"/g, "")}"` : address}`;

function Card({ target, mailboxId, canBlock, actions, ownAddresses, onClose, onPin, hoverHandlers }: {
  target: CardState; mailboxId: string; canBlock: boolean; actions: ContactActions; ownAddresses: string[];
  onClose: (refocus: boolean) => void; onPin: () => void;
  hoverHandlers: { onMouseEnter: () => void; onMouseLeave: () => void };
}) {
  const toast = useToast();
  const box = useRef<HTMLDivElement>(null);
  const address = target.address.toLowerCase();
  /** One of the mailbox's own addresses (primary or alias): nothing to block. */
  const self = target.self || ownAddresses.some((a) => a.toLowerCase() === address);
  const [colleague, setColleague] = useState<Person | null>(null);
  const [contact, setContact] = useState<Contact | null | undefined>(undefined);
  const [editing, setEditing] = useState<{ name: string; company: string; jobTitle: string } | null>(null);
  const [busy, setBusy] = useState(false);
  /** The latest onClose, so the page listeners below are added once, not again on every render (scrolling re-renders the card). */
  const closeRef = useRef(onClose);
  useLayoutEffect(() => { closeRef.current = onClose; });

  useEffect(() => {
    let live = true;
    api<Person[]>(`chat/people?q=${encodeURIComponent(address)}`).then((r) => { if (live) setColleague(r.find((p) => p.email.toLowerCase() === address) ?? null); }, () => undefined);
    api<Contact[]>(`contacts?q=${encodeURIComponent(address)}`).then((r) => { if (live) setContact(r.find((c) => c.emails.some((e) => e.toLowerCase() === address)) ?? null); }, () => { if (live) setContact(null); });
    return () => { live = false; };
  }, [address]);

  // Opened on purpose (click or keyboard): focus goes into the card. Hovering leaves it where it is.
  useEffect(() => { if (!target.hover) box.current?.querySelector<HTMLElement>("button, input")?.focus(); }, [target.hover, editing]);

  useEffect(() => {
    const down = (e: MouseEvent) => {
      const n = e.target as Node;
      if (box.current?.contains(n) || target.anchor.contains(n)) return;
      // A confirmation asked from the card is above it: clicks there don't close it.
      if ((n as HTMLElement).closest?.(".modal-back")) return;
      closeRef.current(false);
    };
    document.addEventListener("mousedown", down);
    return () => document.removeEventListener("mousedown", down);
  }, [target.anchor]);

  // Escape closes the card even when it was opened by hovering (focus is still on the page then), before the
  // page's own shortcuts see the key. With focus in the card, its own handler below deals with it; with focus in a
  // text field elsewhere (the quick reply), Escape belongs to that field.
  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || e.defaultPrevented || box.current?.contains(document.activeElement) || document.querySelector(".modal-back")) return;
      const act = document.activeElement as HTMLElement | null;
      if (act && (act.isContentEditable || ["INPUT", "TEXTAREA", "SELECT"].includes(act.tagName))) return;
      e.preventDefault(); e.stopPropagation();
      closeRef.current(false);
    };
    window.addEventListener("keydown", key, true);
    return () => window.removeEventListener("keydown", key, true);
  }, []);

  // Placed next to its name, and again when the page scrolls or the window is resized; never wider or taller than the window.
  usePopoverRelayout();
  useLayoutEffect(() => {
    const el = box.current;
    if (!el) return;
    const w = Math.min(WIDTH, window.innerWidth - 16);
    const pos = popoverPosition(target.anchor.getBoundingClientRect(), w, Math.min(el.offsetHeight, window.innerHeight - 16), window.innerWidth, window.innerHeight);
    el.style.width = `${w}px`; el.style.left = `${pos.left}px`; el.style.top = `${pos.top}px`;
  });

  const name = contact?.displayName || colleague?.name || target.name || target.address;
  const org = colleague ? [colleague.jobTitle, tr("Colleague")].filter(Boolean).join(" · ") : [contact?.jobTitle, contact?.company].filter(Boolean).join(" · ");

  const copy = async () => {
    try { await navigator.clipboard.writeText(target.address); toast({ text: tr("Address copied") }); }
    catch { toast({ text: tr("Couldn't copy the address"), kind: "error" }); }
  };
  const chat = async () => {
    if (!colleague) return;
    setBusy(true);
    try { const c = await api<{ id: string }>("chat/conversations", { body: { userIds: [colleague.id] } }); onClose(false); openChat(c.id); }
    catch (e) { toast({ text: errText(e), kind: "error" }); setBusy(false); }
  };
  const block = async () => {
    if (!(await askConfirm(tr("Block {address}? New mail from this address will go to Spam.", { address: target.address }), { title: "Block sender", ok: "Block", danger: true }))) return;
    try { await api(`mailboxes/${mailboxId}/sender-lists`, { body: { listType: "block", value: address } }); toast({ text: tr("{address} is blocked. Change this in Settings → Anti-spam.", { address: target.address }) }); onClose(false); }
    catch (e) { toast({ text: errText(e), kind: "error" }); }
  };
  const save = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!editing) return;
    setBusy(true);
    const fields = { displayName: editing.name.trim(), company: editing.company.trim() || null, jobTitle: editing.jobTitle.trim() || null };
    try {
      const saved = contact
        ? await api<Contact>(`contacts/${contact.id}`, { method: "PUT", body: { firstName: contact.firstName, lastName: contact.lastName, emails: contact.emails, phones: contact.phones, address: contact.address, birthday: contact.birthday, notes: contact.notes, groups: contact.groups, favorite: contact.favorite, ...fields } })
        : await api<Contact>("contacts", { body: { emails: [address], ...fields } });
      setContact(saved);
      setEditing(null);
      toast({ text: tr("Contact saved") });
    } catch (err) { toast({ text: errText(err), kind: "error" }); }
    finally { setBusy(false); }
  };

  return createPortal(
    <div ref={box} className="contact-card" role="dialog" aria-label={tr("Contact card for {name}", { name })} style={{ left: -9999, top: -9999, width: WIDTH }}
      {...hoverHandlers} onMouseDown={onPin}
      onBlur={(e) => {
        // Focus moved somewhere else on the page (Tab past the last action): the card goes. Not for its own confirmations.
        const to = e.relatedTarget as HTMLElement | null;
        if (to && !box.current?.contains(to) && !target.anchor.contains(to) && !to.closest(".modal-back")) onClose(false);
      }}
      onKeyDown={(e) => { e.stopPropagation(); if (e.key === "Escape") { e.preventDefault(); if (editing) setEditing(null); else onClose(true); } }}>
      <div className="contact-card-head">
        <div className="avatar" aria-hidden style={{ width: 44, height: 44, fontSize: 16 }}>{initials(name === target.address ? null : name, target.address)}</div>
        <div style={{ minWidth: 0 }}>
          <div className="contact-card-name">{name}</div>
          <div className="contact-card-sub muted" title={target.address}>{target.address}</div>
          {org && <div className="contact-card-sub muted">{org}</div>}
        </div>
      </div>
      {editing ? (
        <form className="contact-card-form" onSubmit={(e) => void save(e)}>
          <label className="field">{tr("Name")}<input className="input" value={editing.name} maxLength={200} onChange={(e) => setEditing({ ...editing, name: e.target.value })} /></label>
          <label className="field">{tr("Company")}<input className="input" value={editing.company} maxLength={200} onChange={(e) => setEditing({ ...editing, company: e.target.value })} /></label>
          <label className="field">{tr("Job title")}<input className="input" value={editing.jobTitle} maxLength={200} onChange={(e) => setEditing({ ...editing, jobTitle: e.target.value })} /></label>
          <div className="row" style={{ justifyContent: "flex-end" }}>
            <button type="button" className="btn btn-ghost" onClick={() => setEditing(null)}>{tr("Cancel")}</button>
            <button type="submit" className="btn btn-primary" disabled={busy}>{tr("Save")}</button>
          </div>
        </form>
      ) : (
        <div className="contact-card-actions">
          {actions.compose && <button type="button" onClick={() => { onClose(false); actions.compose!(target.name ? `"${target.name.replace(/"/g, "")}" <${target.address}>` : target.address); }}><Mail {...I} />{tr("Send email")}</button>}
          {actions.chat && colleague && <button type="button" disabled={busy} onClick={() => void chat()}><MessageSquare {...I} />{tr("Chat")}</button>}
          {contact !== undefined && (
            <button type="button" onClick={() => setEditing({ name: contact?.displayName ?? colleague?.name ?? target.name ?? "", company: contact?.company ?? "", jobTitle: contact?.jobTitle ?? colleague?.jobTitle ?? "" })}>
              {contact ? <><BookUser {...I} />{tr("Edit contact")}</> : <><UserPlus {...I} />{tr("Add to contacts")}</>}
            </button>
          )}
          {actions.search && <button type="button" onClick={() => { onClose(false); actions.search!(fromQuery(target.address)); }}><Search {...I} />{tr("Search mail from this person")}</button>}
          <button type="button" onClick={() => void copy()}><Copy {...I} />{tr("Copy address")}</button>
          {canBlock && !self && !colleague && <button type="button" className="danger" onClick={() => void block()}><Ban {...I} />{tr("Block sender")}</button>}
        </div>
      )}
    </div>,
    document.body,
  );
}

/**
 * Names in a message header that open a contact card: on click or Enter (focus goes into the card, Escape brings
 * it back), or after hovering for 400 ms (the card closes again when the pointer leaves both).
 */
export function useContactCard({ mailboxId, canBlock, actions, ownAddresses }: { mailboxId: string; canBlock: boolean; actions: ContactActions; ownAddresses?: string[] }) {
  const [card, setCard] = useState<CardState | null>(null);
  const timer = useRef<number | undefined>(undefined);
  const clear = () => window.clearTimeout(timer.current);
  const leave = () => { clear(); timer.current = window.setTimeout(() => setCard((c) => (c?.hover ? null : c)), 250); };
  useEffect(() => () => window.clearTimeout(timer.current), []);

  const trigger = (t: Target) => ({
    onClick: (e: React.MouseEvent<HTMLElement>) => { e.stopPropagation(); clear(); const anchor = e.currentTarget; setCard((c) => (c && !c.hover && c.anchor === anchor ? null : { ...t, anchor, hover: false })); },
    onMouseEnter: (e: React.MouseEvent<HTMLElement>) => { const anchor = e.currentTarget; clear(); timer.current = window.setTimeout(() => setCard((c) => (c && !c.hover ? c : { ...t, anchor, hover: true })), 400); },
    onMouseLeave: leave,
    "aria-haspopup": "dialog" as const,
  });
  const close = (refocus: boolean) => { const anchor = card?.anchor; setCard(null); if (refocus) anchor?.focus(); };
  const node = card && typeof document !== "undefined" ? (
    <Card key={card.address} target={card} mailboxId={mailboxId} canBlock={canBlock} actions={actions} ownAddresses={ownAddresses ?? []} onClose={close}
      onPin={() => setCard((c) => (c?.hover ? { ...c, hover: false } : c))} hoverHandlers={{ onMouseEnter: clear, onMouseLeave: () => { if (card.hover) leave(); } }} />
  ) : null;
  return { trigger, node };
}

"use client";
/**
 * Admin console → Mail log: search the mail that went through the server (sender, recipient, subject, dates,
 * direction, status) and open a message's trace: how it arrived or left, the sender checks, the spam verdict and
 * where it ended up. Metadata only (src/server/admin/mail-log.ts).
 */
import { useEffect, useRef, useState } from "react";
import { Download, Search, X } from "lucide-react";
import { api } from "../api";
import { Modal, useToast } from "../mail/ui";
import { fmt as fmtDate, fromInput } from "../time";
import { errText } from "../apps/dialogs";
import { t as tr } from "../i18n";
import { EmptyState } from "./EmptyState";
import { LoadError } from "./LoadError";
import { TableScroll } from "./listTools";

type Direction = "incoming" | "outgoing" | "internal";
type Status = "delivered" | "queued" | "bounced" | "spam" | "quarantined" | "rejected" | "cancelled";
type Row = { key: string; time: string; direction: Direction; status: Status; from: string; to: string; subject: string };
type Page = { rows: Row[]; nextCursor: string | null; since: string; retentionDays: number };
type TraceEvent = { at: string; kind: string; [k: string]: unknown };
type Detail = Row & { messageIdHeader: string | null; envelopeFrom: string | null; mailbox: string | null; events: TraceEvent[] };

const I = { size: 16, strokeWidth: 1.6 };
const DIRECTIONS: [Direction, string][] = [["incoming", "Incoming"], ["outgoing", "Outgoing"], ["internal", "Internal"]];
const STATUSES: [Status, string][] = [["delivered", "Delivered"], ["queued", "Queued or retrying"], ["bounced", "Bounced or failed"], ["spam", "Delivered to Spam"], ["quarantined", "Quarantined"], ["rejected", "Refused"], ["cancelled", "Cancelled"]];
const directionLabel = (d: Direction) => tr(DIRECTIONS.find(([k]) => k === d)?.[1] ?? d);
const statusLabel = (s: Status) => tr(STATUSES.find(([k]) => k === s)?.[1] ?? s);
/** A coloured dot beside the status text (the text says it; the colour only helps scanning). */
const DOT: Record<Status, string> = { delivered: "var(--flag-followup)", queued: "var(--accent)", bounced: "var(--danger)", rejected: "var(--danger)", spam: "var(--series-2)", quarantined: "var(--series-2)", cancelled: "var(--fg-muted)" };

function StatusText({ s }: { s: Status }) {
  return <span style={{ whiteSpace: "nowrap" }}><span aria-hidden="true" style={{ display: "inline-block", width: 8, height: 8, borderRadius: "50%", background: DOT[s], marginRight: 6 }} />{statusLabel(s)}</span>;
}

type Form = { sender: string; recipient: string; subject: string; from: string; to: string; direction: string; status: string };
const EMPTY: Form = { sender: "", recipient: "", subject: "", from: "", to: "", direction: "", status: "" };

/** The day after a yyyy-mm-dd date (the "to" date includes the whole day). */
const nextDay = (v: string) => { const [y, m, d] = v.split("-").map(Number); return new Date(Date.UTC(y!, m! - 1, d! + 1)).toISOString().slice(0, 10); };

function queryOf(f: Form): URLSearchParams {
  const q = new URLSearchParams();
  for (const k of ["sender", "recipient", "subject", "direction", "status"] as const) if (f[k].trim()) q.set(k, f[k].trim());
  const from = f.from ? fromInput(f.from) : null;
  const to = f.to ? fromInput(nextDay(f.to)) : null;
  if (from) q.set("from", from.toISOString());
  if (to) q.set("to", to.toISOString());
  return q;
}

export function MailLogSection() {
  const [draft, setDraft] = useState<Form>(EMPTY);
  const [applied, setApplied] = useState<Form>(EMPTY);
  const [page, setPage] = useState<Page | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loadingMore, setLoadingMore] = useState(false);
  const [open, setOpen] = useState<string | null>(null);
  /** Bumped by "Try again": the same search once more. */
  const [attempt, setAttempt] = useState(0);
  const toast = useToast();
  // Only the latest search may fill the table.
  const version = useRef(0);
  useEffect(() => {
    const v = ++version.current;
    api<Page>(`admin/mail-log?${queryOf(applied)}`).then((p) => { if (v === version.current) setPage(p); }, (e) => { if (v === version.current) setError(errText(e)); });
  }, [applied, attempt]);
  /** A new search (or the same one again): the table shows "Loading" until it answers. */
  const search = (f: Form) => { setError(null); setPage(null); setApplied(f); setAttempt((n) => n + 1); };
  const more = () => {
    if (!page?.nextCursor) return;
    const v = version.current;
    const q = queryOf(applied); q.set("cursor", page.nextCursor);
    setLoadingMore(true);
    api<Page>(`admin/mail-log?${q}`).then((p) => { if (v === version.current) setPage((cur) => cur && { ...p, rows: [...cur.rows, ...p.rows] }); }, (e) => toast({ text: errText(e), kind: "error" }))
      .finally(() => setLoadingMore(false));
  };
  const filtered = Object.values(applied).some(Boolean);
  const set = (k: keyof Form) => (e: React.ChangeEvent<HTMLInputElement | HTMLSelectElement>) => setDraft({ ...draft, [k]: e.target.value });
  const badRange = Boolean(draft.from && draft.to && draft.to < draft.from);
  return (
    <div className="admin-page">
      <div className="row" style={{ justifyContent: "space-between", flexWrap: "wrap" }}>
        <h2>{tr("Mail log")}</h2>
        <a className="btn" href={`/api/admin/mail-log/export?${queryOf(applied)}`}><Download {...I} />{tr("Export CSV")}</a>
      </div>
      <p className="muted" style={{ marginTop: 0 }}>
        {page ? tr("Mail sent and received in the last {n} days: who sent it, to whom, when, and what happened to it. Message contents are never shown.", { n: page.retentionDays })
          : tr("Mail sent and received recently: who sent it, to whom, when, and what happened to it. Message contents are never shown.")}
      </p>
      <form role="search" aria-label={tr("Search the mail log")} onSubmit={(e) => { e.preventDefault(); if (!badRange) search(draft); }}
        style={{ display: "grid", gridTemplateColumns: "repeat(auto-fill, minmax(190px, 1fr))", gap: 10, alignItems: "end", margin: "8px 0 14px" }}>
        <label className="muted">{tr("Sender")}<input className="input" value={draft.sender} onChange={set("sender")} placeholder={tr("Address or part of it")} maxLength={320} /></label>
        <label className="muted">{tr("Recipient")}<input className="input" value={draft.recipient} onChange={set("recipient")} placeholder={tr("Address or part of it")} maxLength={320} /></label>
        <label className="muted">{tr("Subject")}<input className="input" value={draft.subject} onChange={set("subject")} maxLength={300} /></label>
        <label className="muted">{tr("From date")}<input className="input" type="date" value={draft.from} onChange={set("from")} /></label>
        <label className="muted">{tr("To date")}<input className="input" type="date" value={draft.to} onChange={set("to")} aria-invalid={badRange || undefined} /></label>
        <label className="muted">{tr("Direction")}
          <select className="input" value={draft.direction} onChange={set("direction")}>
            <option value="">{tr("Any direction")}</option>
            {DIRECTIONS.map(([k, l]) => <option key={k} value={k}>{tr(l)}</option>)}
          </select>
        </label>
        <label className="muted">{tr("Status")}
          <select className="input" value={draft.status} onChange={set("status")}>
            <option value="">{tr("Any status")}</option>
            {STATUSES.map(([k, l]) => <option key={k} value={k}>{tr(l)}</option>)}
          </select>
        </label>
        <div className="row" style={{ gap: 8 }}>
          <button className="btn btn-primary" type="submit" disabled={badRange}><Search {...I} />{tr("Search")}</button>
          {(filtered || Object.values(draft).some(Boolean)) && <button className="btn btn-ghost" type="button" onClick={() => { setDraft(EMPTY); search(EMPTY); }}><X {...I} />{tr("Clear")}</button>}
        </div>
      </form>
      {badRange && <div className="muted" role="alert" style={{ color: "var(--danger)", marginTop: -6, marginBottom: 10 }}>{tr("The end date is before the start date.")}</div>}
      {error ? <LoadError error={error} onRetry={() => search(applied)} title="Couldn't load the mail log." />
        : !page ? <div className="muted" role="status">{tr("Loading…")}</div>
          : !page.rows.length ? <EmptyState kind={filtered ? "search" : "empty"} text={filtered ? tr("No messages match this search.") : tr("No mail in the log yet.")} />
            : (
              <>
                <TableScroll>
                  <table className="table">
                    <caption className="sr-only">{tr("Mail log")}</caption>
                    <thead><tr><th scope="col">{tr("Time")}</th><th scope="col">{tr("Direction")}</th><th scope="col">{tr("From")}</th><th scope="col">{tr("To")}</th><th scope="col">{tr("Subject")}</th><th scope="col">{tr("Status")}</th></tr></thead>
                    <tbody>
                      {page.rows.map((r) => (
                        <tr key={r.key} onClick={() => setOpen(r.key)} style={{ cursor: "pointer" }}>
                          <td className="muted" style={{ whiteSpace: "nowrap" }}>{fmtDate(r.time)}</td>
                          <td>{directionLabel(r.direction)}</td>
                          <td style={{ wordBreak: "break-all" }}>{r.from || <span className="muted">{tr("(no sender)")}</span>}</td>
                          <td style={{ wordBreak: "break-all" }}>{r.to}</td>
                          <td>
                            <button type="button" onClick={(e) => { e.stopPropagation(); setOpen(r.key); }}
                              style={{ background: "none", border: 0, padding: 0, color: "var(--accent)", textAlign: "start", cursor: "pointer" }}
                              aria-label={tr("Open the trace of {subject} for {to}", { subject: r.subject || tr("(no subject)"), to: r.to })}>
                              {r.subject || tr("(no subject)")}
                            </button>
                          </td>
                          <td><StatusText s={r.status} /></td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </TableScroll>
                {page.nextCursor && <button className="btn" style={{ marginTop: 10 }} disabled={loadingMore} onClick={more}>{loadingMore ? tr("Loading…") : tr("Load older")}</button>}
              </>
            )}
      {open && <TraceModal id={open} onClose={() => setOpen(null)} />}
    </div>
  );
}

function TraceModal({ id, onClose }: { id: string; onClose: () => void }) {
  const [d, setD] = useState<Detail | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    let live = true;
    api<Detail>(`admin/mail-log/${id}`).then((r) => { if (live) setD(r); }, (e) => { if (live) setError(errText(e)); });
    return () => { live = false; };
  }, [id, attempt]);
  const retry = () => { setError(null); setD(null); setAttempt((n) => n + 1); };
  const facts: [string, React.ReactNode][] = d ? [
    ["Time", fmtDate(d.time)], ["Direction", directionLabel(d.direction)], ["Status", <StatusText key="s" s={d.status} />],
    ["From", d.from || tr("(no sender)")], ...(d.envelopeFrom && d.envelopeFrom.toLowerCase() !== d.from.toLowerCase() ? [["Envelope sender", d.envelopeFrom] as [string, React.ReactNode]] : []),
    ["To", d.to], ...(d.mailbox && d.mailbox.toLowerCase() !== d.to.toLowerCase() ? [["Mailbox", d.mailbox] as [string, React.ReactNode]] : []),
    ["Subject", d.subject || tr("(no subject)")], ...(d.messageIdHeader ? [["Message-ID", d.messageIdHeader] as [string, React.ReactNode]] : []),
  ] : [];
  return (
    <Modal title={tr("Message trace")} onClose={onClose}>
      {error ? <LoadError error={error} onRetry={retry} title="Couldn't load the message trace." />
        : !d ? <div className="muted" role="status">{tr("Loading…")}</div>
          : (
            <div style={{ maxWidth: 640 }}>
              <dl style={{ display: "grid", gridTemplateColumns: "max-content 1fr", gap: "4px 14px", margin: "0 0 14px" }}>
                {facts.map(([k, v]) => <div key={k} style={{ display: "contents" }}><dt className="muted">{tr(k)}</dt><dd style={{ margin: 0, wordBreak: "break-word" }}>{v}</dd></div>)}
              </dl>
              <h4 style={{ margin: "0 0 6px" }}>{tr("What happened")}</h4>
              <ol style={{ listStyle: "none", padding: 0, margin: 0, borderInlineStart: "2px solid var(--border)" }}>
                {d.events.map((e, i) => (
                  <li key={i} style={{ padding: "4px 0 8px 12px", position: "relative" }}>
                    <span aria-hidden="true" style={{ position: "absolute", insetInlineStart: -5, top: 10, width: 8, height: 8, borderRadius: "50%", background: "var(--fg-muted)" }} />
                    <div className="muted" style={{ fontSize: 11.5 }}>{fmtDate(e.at)}</div>
                    <div>{describe(e)}</div>
                  </li>
                ))}
              </ol>
              <div className="row" style={{ justifyContent: "flex-end", marginTop: 12 }}><button className="btn" onClick={onClose}>{tr("Close")}</button></div>
            </div>
          )}
    </Modal>
  );
}

const str = (v: unknown) => (typeof v === "string" ? v : v === null || v === undefined ? "" : String(v));
/** A server's answer or a refusal reason, as sent (protocol text, not translated). */
const Raw = ({ v }: { v: unknown }) => (str(v) ? <div className="muted" style={{ fontFamily: "ui-monospace, monospace", fontSize: 11.5, wordBreak: "break-word" }}>{str(v)}</div> : null);

function describe(e: TraceEvent): React.ReactNode {
  switch (e.kind) {
    case "connect":
      return (
        <>
          {e.ip ? tr("Received from {ip}", { ip: str(e.ip) }) : tr("Received")}
          {e.helo ? <span className="muted"> · {tr("introduced itself as {name}", { name: str(e.helo) })}</span> : null}
          {e.mailFrom ? <div className="muted">{tr("Envelope sender: {address}", { address: str(e.mailFrom) })}</div> : <div className="muted">{tr("No envelope sender (an automatic reply or bounce)")}</div>}
        </>
      );
    case "released": return tr("Released from quarantine by an administrator");
    case "approved": return tr("Approved by a group moderator");
    case "auth": {
      const parts = (["spf", "dkim", "dmarc", "arc"] as const).filter((k) => e[k]).map((k) => `${k.toUpperCase()} ${str(e[k])}`);
      return <>{tr("Sender checks: {results}", { results: parts.join(", ") })}{e.dmarcPolicy ? <span className="muted"> · {tr("DMARC policy of the sender's domain: {policy}", { policy: str(e.dmarcPolicy) })}</span> : null}</>;
    }
    case "spam_check": return <>{tr("Spam filter score: {score}", { score: str(e.score) })}{e.reasons ? <Raw v={e.reasons} /> : null}</>;
    case "outcome": return outcome(e);
    case "smtp_refused":
      return <>{e.temporary ? tr("Refused for now while the sending server was connected; it may try again") : tr("Refused while the sending server was connected")}<Raw v={e.reason} /></>;
    case "submitted": return tr("Sent from {mailbox}", { mailbox: str(e.mailbox) });
    case "local_delivered": return tr("Delivered to the recipient's mailbox on this server");
    case "local_failed": return <>{tr("Couldn't be delivered to the recipient's mailbox on this server")}<Raw v={e.response} /></>;
    case "attempt": {
      const n = typeof e.attempt === "number" ? e.attempt : null;
      const what = e.outcome === "sent" ? tr("Accepted by the receiving server")
        : e.outcome === "deferred" ? tr("Not accepted yet; will try again")
          : e.outcome === "bounced" ? tr("Refused by the receiving server")
            : tr("Given up");
      return <>{n ? tr("Attempt {n}: {result}", { n, result: what }) : what}<Raw v={e.response} /></>;
    }
    case "retry": return <>{tr("Waiting to try again (attempts so far: {n})", { n: str(e.attempts) })}<Raw v={e.response} /></>;
    case "waiting": return tr("Waiting to be sent");
    case "cancelled": return tr("Sending was cancelled");
    default: return e.kind;
  }
}

function outcome(e: TraceEvent): React.ReactNode {
  const mailbox = str(e.mailbox);
  switch (e.outcome) {
    case "delivered":
      return <>{mailbox ? tr("Delivered to {mailbox}", { mailbox }) : tr("Delivered")}{e.viaGroup ? <span className="muted"> · {tr("as a group member")}</span> : null}</>;
    case "duplicate": return tr("Already delivered earlier; this copy was ignored");
    case "spam": return <>{mailbox ? tr("Delivered to the Spam folder of {mailbox}", { mailbox }) : tr("Delivered to Spam")}{e.viaGroup ? <span className="muted"> · {tr("as a group member")}</span> : null}</>;
    case "quarantined":
      if (/moderator/i.test(str(e.reason))) return tr("Held for the group's moderators");
      return <>{tr("Held in quarantine")}{e.stillHeld === false ? <span className="muted"> · {tr("since released or deleted")}</span> : e.stillHeld ? <span className="muted"> · {tr("still waiting for an administrator")}</span> : null}</>;
    case "over_quota": return mailbox ? tr("Not delivered: the mailbox {mailbox} is full", { mailbox }) : tr("Not delivered: the mailbox is full");
    default: return <>{tr("Refused")}<Raw v={e.reason} /></>;
  }
}

"use client";
/**
 * Phishing protection in the reader (server: mail/sender-check.ts, mail/link-warnings.ts, mail/phishing-reports.ts):
 * the "External" tag, the impersonation warning, the question before opening a misleading link, and "Report phishing".
 */
import { AlertTriangle } from "lucide-react";
import { api } from "../api";
import { askConfirm, errText } from "../apps/dialogs";
import { t as tr } from "../i18n";

export type Impersonation = { kind: "directory"; name: string } | { kind: "contact"; name: string } | { kind: "address"; name: string } | { kind: "domain"; domain: string };
export type SenderCheck = { external: boolean; showExternalTag: boolean; impersonation: Impersonation | null };
type Checked = { senderCheck?: SenderCheck | null; fromAddress: string | null };

/** A small tag beside the sender: mail from outside the organization (the organization can turn it off). */
export function ExternalTag({ m }: { m: Checked }) {
  if (!m.senderCheck?.showExternalTag) return null;
  return <span className="chip external-tag" title={tr("This message came from outside your organization")} style={{ marginLeft: 6, fontSize: 10.5, padding: "0 6px", background: "transparent", border: "1px solid var(--border)", color: "var(--fg-muted)", fontWeight: 500 }}>{tr("External")}</span>;
}

/** The warning on outside mail made to look like it comes from someone the person trusts. */
export function SenderBanner({ m }: { m: Checked }) {
  const i = m.senderCheck?.impersonation;
  if (!i) return null;
  const address = m.fromAddress ?? "";
  const text = i.kind === "directory" ? tr("Be careful: this message comes from {address}, outside your organization, but the sender's name matches {name} in your organization.", { address, name: i.name })
    : i.kind === "contact" ? tr("Be careful: the sender's name matches your contact {name}, but this message comes from a different address ({address}).", { address, name: i.name })
      : i.kind === "address" ? tr("Be careful: the sender's name shows {name}, but this message comes from {address}, outside your organization.", { address, name: i.name })
        : tr("Be careful: this message comes from {domain}, which looks like your organization's domain {own} but isn't.", { domain: address.slice(address.lastIndexOf("@") + 1), own: i.domain });
  return <div className="banner error" role="alert"><AlertTriangle size={17} strokeWidth={1.6} />{text}</div>;
}

/** The question asked before opening a link the server marked (data-link-warn). */
export function linkQuestion(kind: string, host: string, shown: string | null): string {
  switch (kind) {
    case "mismatch": return tr("This link goes to {host}, not {shown}. Continue?", { host, shown: shown ?? "" });
    case "ip": return tr("This link goes to {host}, a numeric internet address instead of a website name. Continue?", { host });
    case "lookalike": return tr("This link goes to {host}, which looks like your organization's domain but isn't. Continue?", { host });
    case "punycode": return tr("This link goes to {host}, written with international letters that can imitate others ({shown}). Continue?", { host, shown: shown ?? host });
    default: return tr("This link goes through {host}, a link shortener that hides where it really leads. Continue?", { host });
  }
}

/**
 * Asks before a marked link in the message frame opens (click, middle click, Enter). The frame's document is
 * replaced when the message is shown again, and the listeners go with it.
 */
export function guardLinks(doc: Document | null | undefined) {
  if (!doc || (doc as Document & { __linkGuard?: boolean }).__linkGuard) return;
  (doc as Document & { __linkGuard?: boolean }).__linkGuard = true;
  const handler = (e: MouseEvent) => {
    const target = e.target as Element | null; // from the frame's realm: no instanceof
    const a = target?.closest?.("a[data-link-warn]") as HTMLAnchorElement | null;
    if (!a || (e.type === "auxclick" && e.button !== 1)) return;
    e.preventDefault();
    e.stopPropagation();
    const href = a.href;
    void askConfirm(linkQuestion(a.getAttribute("data-link-warn") ?? "", a.getAttribute("data-link-host") ?? "", a.getAttribute("data-link-shown")), { title: "Check this link", ok: "Open link", danger: true })
      .then((ok) => { if (ok) window.open(href, "_blank", "noopener,noreferrer"); });
  };
  doc.addEventListener("click", handler, true);
  doc.addEventListener("auxclick", handler, true);
}

/** "Report phishing": confirms, then the server moves it to Spam, records it and tells the administrators. */
export async function reportPhishing(mailboxId: string, messageId: string, toast: (t: { text: string; kind?: "error" }) => void): Promise<boolean> {
  const ok = await askConfirm(tr("Report this message as phishing? It moves to Spam, the sender is blocked, and your administrators are told so they can remove it for everyone."), { title: "Report phishing", ok: "Report phishing", danger: true });
  if (!ok) return false;
  try {
    await api(`mailboxes/${mailboxId}/messages/${messageId}/report-phishing`, { method: "POST" });
    toast({ text: tr("Reported as phishing and moved to Spam") });
    return true;
  } catch (e) { toast({ text: errText(e), kind: "error" }); return false; }
}

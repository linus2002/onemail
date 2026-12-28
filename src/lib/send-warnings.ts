/**
 * Checks made before a message is sent (the composer, quick reply and the pop-out composer): a mentioned attachment
 * that isn't attached, recipients outside the organization, an empty subject, and Reply all to many people. Each
 * can be turned off in Settings → Compose (preferences.sendWarnings). Pure, so the server tests can run it.
 */

export type SendWarningSettings = { attachment: boolean; external: boolean; emptySubject: boolean; replyAll: boolean; replyAllThreshold: number };
export const DEFAULT_SEND_WARNINGS: SendWarningSettings = { attachment: true, external: true, emptySubject: true, replyAll: true, replyAllThreshold: 10 };

export type SendWarning =
  | { kind: "attachment" }
  | { kind: "external"; addresses: string[] }
  | { kind: "emptySubject" }
  | { kind: "replyAll"; count: number };

/**
 * Words that say a file comes with the message, in English, Spanish, French, German, Portuguese and Filipino. Whole
 * words only ("attachment", not "detachment"); the letters around a match must not be letters too.
 */
const ATTACHMENT_WORDS = [
  // English
  "attach", "attached", "attaching", "attachment", "attachments", "enclosed", "enclosing",
  // Spanish
  "adjunto", "adjunta", "adjuntos", "adjuntas", "adjuntado", "adjuntada", "adjuntar", "adjunté", "adjuntamos", "archivo adjunto", "anexo", "anexos",
  // French
  "pièce jointe", "pièces jointes", "piece jointe", "pieces jointes", "ci-joint", "ci-jointe", "ci-joints", "ci-jointes", "je joins", "en annexe",
  // German
  "anhang", "anhänge", "im anhang", "angehängt", "angehängte", "anbei", "beigefügt", "beigefügte", "beiliegend", "anlage",
  // Portuguese
  "anexo", "anexa", "anexado", "anexada", "anexados", "anexadas", "em anexo", "segue anexo", "anexei", "anexamos",
  // Filipino
  "nakalakip", "kalakip", "ilakip", "inilakip", "naka-attach", "naka-attached", "in-attach",
];
const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const ATTACHMENT_RE = new RegExp(`(?<![\\p{L}\\p{N}])(?:${[...new Set(ATTACHMENT_WORDS)].sort((a, b) => b.length - a.length).map((w) => escape(w).replace(/ /g, "\\s+")).join("|")})(?![\\p{L}\\p{N}])`, "iu");

/** Whether the text says something is attached. Quoted lines ("> …") are skipped: they are the earlier messages. */
export function mentionsAttachment(text: string): boolean {
  const own = text.split(/\r?\n/).filter((l) => !/^\s*>/.test(l)).join("\n");
  return ATTACHMENT_RE.test(own.normalize("NFC"));
}

/** The addresses in a To / Cc / Bcc field ("Name <a@b.example>, c@d.example"), lowercased, each once. */
export function fieldAddresses(field: string): string[] {
  const out: string[] = [];
  for (const part of field.match(/(?:"[^"]*"|[^,;])+/g) ?? []) {
    const s = part.trim();
    if (!s) continue;
    const a = (/<([^>]*)>\s*$/.exec(s)?.[1] ?? s).trim().toLowerCase();
    if (a.includes("@") && !out.includes(a)) out.push(a);
  }
  return out;
}

/** Addresses not on one of the organization's domains (or a subdomain of one). */
export function externalAddresses(addresses: string[], orgDomains: string[]): string[] {
  const own = orgDomains.map((d) => d.toLowerCase());
  return addresses.filter((a) => {
    const domain = a.slice(a.lastIndexOf("@") + 1);
    return !own.some((d) => domain === d || domain.endsWith(`.${d}`));
  });
}

export type SendCheckInput = {
  to: string; cc: string; bcc: string; subject: string;
  /** The person's own text (without the quoted message). */
  text: string;
  /** Files attached or sent as links. */
  attachments: number;
  replyAll: boolean;
};

/**
 * The warnings to show before sending, in a fixed order. `orgDomains` null: not known (the external check is
 * skipped rather than warning about everyone).
 */
export function sendWarnings(input: SendCheckInput, settings: Partial<SendWarningSettings> | undefined, orgDomains: string[] | null): SendWarning[] {
  const s = { ...DEFAULT_SEND_WARNINGS, ...settings };
  const out: SendWarning[] = [];
  if (s.attachment && input.attachments === 0 && mentionsAttachment(`${input.subject}\n${input.text}`)) out.push({ kind: "attachment" });
  const all = [...new Set([...fieldAddresses(input.to), ...fieldAddresses(input.cc), ...fieldAddresses(input.bcc)])];
  if (s.external && orgDomains && orgDomains.length) {
    const ext = externalAddresses(all, orgDomains);
    if (ext.length) out.push({ kind: "external", addresses: ext });
  }
  if (s.emptySubject && !input.subject.trim()) out.push({ kind: "emptySubject" });
  if (s.replyAll && input.replyAll && all.length > s.replyAllThreshold) out.push({ kind: "replyAll", count: all.length });
  return out;
}

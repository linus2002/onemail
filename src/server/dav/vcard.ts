/**
 * vCard for CardDAV: reading contacts devices send and writing contacts for devices.
 * Devices may send vCard 3.0 or 4.0; Relaymail writes 3.0 (understood by every client).
 * The device's own text is kept beside the contact (dav_raw), so photos, extra addresses and
 * other fields Relaymail doesn't model survive a round trip.
 */
import { normalizeBirthday, parseVcf, toVcf, type CardContact } from "../apps/formats";
import { escapeText, foldLine, parseComponents } from "./ical";

export type DeviceCard =
  | { kind: "contact"; uid: string | null; contact: CardContact }
  /** Apple's contact groups (and other cards Relaymail doesn't model): stored as sent. */
  | { kind: "other"; uid: string | null };

export function readCard(text: string): DeviceCard {
  const card = parseComponents(text);
  if (!card || card.name !== "VCARD") throw new Error("Not a vCard");
  const value = (name: string) => card.props.find((p) => p.name === name)?.value.trim();
  const uid = value("UID")?.replace(/^urn:uuid:/i, "").slice(0, 255) || null;
  const kind = (value("KIND") ?? value("X-ADDRESSBOOKSERVER-KIND") ?? "").toLowerCase();
  if (kind && kind !== "individual") return { kind: "other", uid };
  const parsed = parseVcf(text)[0];
  if (!parsed) throw new Error("The vCard has no contact");
  const clip = (s: string | null, n: number) => (s === null ? null : s.slice(0, n) || null);
  const contact: CardContact = {
    firstName: parsed.firstName.slice(0, 100), lastName: parsed.lastName.slice(0, 100),
    displayName: (parsed.displayName || "Unnamed").slice(0, 200),
    emails: [...new Set(parsed.emails.map((e) => e.replace(/^mailto:/i, "")).filter((e) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e) && e.length <= 320))].slice(0, 20),
    phones: parsed.phones.map((p) => p.replace(/^tel:/i, "").trim().slice(0, 40)).filter(Boolean).slice(0, 20),
    company: clip(parsed.company, 200), jobTitle: clip(parsed.jobTitle, 200), address: clip(parsed.address, 1000),
    birthday: parsed.birthday ? normalizeBirthday(parsed.birthday) : null, notes: clip(parsed.notes, 10000),
    groups: parsed.groups.map((g) => g.trim().slice(0, 60)).filter(Boolean).slice(0, 50),
  };
  return { kind: "contact", uid, contact };
}

/** A contact as a vCard 3.0 resource, with its UID and revision. */
export function writeCard(c: CardContact, uid: string, updatedAt: Date): string {
  const lines = toVcf([c]).trimEnd().split("\r\n");
  const at = lines.findIndex((l) => l.startsWith("VERSION:"));
  lines.splice(at + 1, 0, foldLine(`UID:${escapeText(uid)}`), `REV:${updatedAt.toISOString().replace(/\.\d{3}/, "")}`);
  return lines.join("\r\n") + "\r\n";
}

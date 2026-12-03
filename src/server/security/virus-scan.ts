/**
 * Attachment malware scanning through ClamAV's clamd daemon (TCP, INSTREAM).
 *
 * Off unless CLAMAV_HOST is set; attachments then keep scan_status "unscanned".
 * When it is set, scanning fails closed: if clamd cannot be reached, inbound mail
 * gets a temporary SMTP error (the sender retries) and uploads are refused, so
 * nothing slips through unscanned while the scanner is down.
 *
 * scan_status values: unscanned (scanning off), clean, infected, too_large
 * (bigger than CLAMAV_MAX_BYTES, which should match clamd's StreamMaxLength).
 */
import net from "node:net";
import { env } from "../env";
import { AppError } from "../platform/errors";

export type ScanStatus = "unscanned" | "clean" | "infected" | "too_large";
export type ScanVerdict = { status: "clean" } | { status: "infected"; signature: string } | { status: "too_large" };

export interface VirusScanner {
  scan(data: Buffer): Promise<ScanVerdict>;
}

/** The scanner is configured but could not give an answer (unreachable, timeout, clamd error). */
export class ScannerUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ScannerUnavailableError";
  }
}

const CHUNK = 64 * 1024;

/** Signature names end up in SMTP replies and UI text: keep them to plain characters. */
export function cleanSignature(sig: string): string {
  return sig.replace(/[^\w.:+\-/]/g, "").slice(0, 100) || "unknown";
}

export function clamdScanner(o: { host: string; port: number; timeoutMs: number; maxBytes: number }): VirusScanner {
  return {
    scan(data) {
      if (data.length > o.maxBytes) return Promise.resolve({ status: "too_large" });
      return new Promise<ScanVerdict>((resolve, reject) => {
        let reply = "";
        let settled = false;
        const finish = (fn: () => void) => { if (!settled) { settled = true; socket.destroy(); fn(); } };
        const fail = (why: string) => finish(() => reject(new ScannerUnavailableError(`Virus scanner: ${why}`)));
        const parse = () => {
          const line = reply.replace(/\0[\s\S]*$/, "").trim();
          if (/^stream: OK$/.test(line)) return finish(() => resolve({ status: "clean" }));
          const found = /^stream: (.+) FOUND$/.exec(line);
          if (found) return finish(() => resolve({ status: "infected", signature: cleanSignature(found[1]!) }));
          if (/size limit exceeded/i.test(line)) return finish(() => resolve({ status: "too_large" }));
          fail(line ? `unexpected reply "${line.slice(0, 200)}"` : "connection closed without a reply");
        };
        const socket = net.connect({ host: o.host, port: o.port });
        socket.setTimeout(o.timeoutMs, () => fail(`no reply within ${o.timeoutMs} ms`));
        socket.on("data", (d) => { reply += d.toString("utf8"); if (reply.includes("\0")) parse(); });
        socket.on("end", parse);
        // clamd may close early (e.g. size limit) while we are still writing: use its reply if there is one.
        socket.on("error", (e) => (reply ? parse() : fail(e.message)));
        socket.on("connect", () => {
          socket.write("zINSTREAM\0");
          for (let i = 0; i < data.length; i += CHUNK) {
            const part = data.subarray(i, i + CHUNK);
            const len = Buffer.alloc(4);
            len.writeUInt32BE(part.length);
            socket.write(len);
            socket.write(part);
          }
          socket.write(Buffer.alloc(4)); // zero-length chunk ends the stream
        });
      });
    },
  };
}

let override: VirusScanner | null | undefined;

/** Replaces the configured scanner (tests); `undefined` goes back to the environment, `null` turns scanning off. */
export function setVirusScanner(s: VirusScanner | null | undefined): void {
  override = s;
}

/** The configured scanner, or null when scanning is off. */
export function virusScanner(): VirusScanner | null {
  if (override !== undefined) return override;
  const e = env();
  if (!e.CLAMAV_HOST) return null;
  return clamdScanner({ host: e.CLAMAV_HOST, port: e.CLAMAV_PORT, timeoutMs: e.CLAMAV_TIMEOUT_MS, maxBytes: e.CLAMAV_MAX_BYTES });
}

/** Scans one file. Returns null when scanning is off. Throws ScannerUnavailableError when the scanner is down. */
export async function scanFile(data: Buffer): Promise<ScanVerdict | null> {
  const s = virusScanner();
  return s ? s.scan(data) : null;
}

/** Infected attachments (only possible through imports) are never served or sent on. */
export function assertDownloadable(att: { scanStatus: string; filename: string }): void {
  if (att.scanStatus === "infected") throw new AppError("forbidden", `"${att.filename}" contains a virus and can't be opened or downloaded`);
}

/**
 * For files people add themselves (uploads, mail apps sending): returns the status to store,
 * or throws a user-facing error for an infected file or an unreachable scanner.
 */
/** Logs a detection for the organization's admins (Admin → Security). Never fails the caller. */
export async function recordDetection(d: { orgId: string; mailboxId?: string | null; source: "inbound" | "import" | "upload" | "mail_app"; signature: string; filename?: string | null; sender?: string | null; subject?: string | null }) {
  const { getDb, schema } = await import("../db");
  await getDb().insert(schema.virusDetections).values({ ...d, filename: d.filename?.slice(0, 255) ?? null, sender: d.sender?.slice(0, 320) ?? null, subject: d.subject?.slice(0, 500) ?? null }).catch((e: unknown) => console.error("[virus-scan] couldn't log detection", e));
}

export async function scanUpload(data: Buffer, filename: string, log?: { orgId: string; mailboxId: string; source: "upload" | "mail_app" }): Promise<ScanStatus> {
  let v: ScanVerdict | null;
  try {
    v = await scanFile(data);
  } catch (err) {
    if (err instanceof ScannerUnavailableError) {
      console.error("[virus-scan]", err.message);
      throw new AppError("unavailable", "Attachments can't be checked for viruses right now. Try again in a few minutes.");
    }
    throw err;
  }
  if (!v) return "unscanned";
  if (v.status === "infected") {
    if (log) await recordDetection({ ...log, signature: v.signature, filename });
    throw new AppError("invalid_input", `"${filename}" contains a virus (${v.signature}) and can't be attached`);
  }
  return v.status;
}

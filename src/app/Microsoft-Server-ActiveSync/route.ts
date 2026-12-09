/**
 * Exchange ActiveSync (src/server/access/eas): the address phones use for an "Exchange" account.
 * The command handler does the work; this only reads the request and writes the answer.
 */
import type { NextRequest } from "next/server";
import { clientInfo, readBodyLimited } from "@/server/api/http";
import { handleEas } from "@/server/access/eas/server";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

// Attachments sent from a phone can be large; the per-message limit is checked again when mail is sent.
const MAX_BODY = 40 * 1024 * 1024;

async function serve(req: NextRequest) {
  const declared = req.headers.get("content-length");
  if (declared !== null && Number(declared) > MAX_BODY) return new Response(null, { status: 413 });
  try {
    // The body is read only after sign-in (handleEas calls the reader then), and as a stream with a size limit, so a
    // request without Content-Length can't fill memory, and nobody can make the server read one without signing in.
    // The request's signal ends a waiting Ping or Sync when the phone hangs up.
    const r = await handleEas({
      method: req.method, query: req.nextUrl.search, headers: req.headers, ip: clientInfo(req).ip, signal: req.signal,
      body: () => (req.method === "POST" ? readBodyLimited(req, MAX_BODY, "Request too large") : Promise.resolve(Buffer.alloc(0))),
    });
    return new Response(r.body ? new Uint8Array(r.body) : null, { status: r.status, headers: r.headers });
  } catch (e) {
    console.error("[eas] request failed", e);
    return new Response(null, { status: 500 });
  }
}

export const OPTIONS = serve;
export const POST = serve;

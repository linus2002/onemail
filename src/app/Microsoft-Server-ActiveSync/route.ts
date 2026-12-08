/**
 * Exchange ActiveSync (src/server/access/eas): the address phones use for an "Exchange" account.
 * The command handler does the work; this only reads the request and writes the answer.
 */
import type { NextRequest } from "next/server";
import { clientInfo } from "@/server/api/http";
import { handleEas } from "@/server/access/eas/server";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

// Attachments sent from a phone can be large; the per-message limit is checked again when mail is sent.
const MAX_BODY = 40 * 1024 * 1024;

async function serve(req: NextRequest) {
  const declared = Number(req.headers.get("content-length") ?? 0);
  if (declared > MAX_BODY) return new Response(null, { status: 413 });
  const body = req.method === "POST" ? Buffer.from(await req.arrayBuffer()) : Buffer.alloc(0);
  if (body.length > MAX_BODY) return new Response(null, { status: 413 });
  try {
    const r = await handleEas({ method: req.method, query: req.nextUrl.search, headers: req.headers, body, ip: clientInfo(req).ip });
    return new Response(r.body ? new Uint8Array(r.body) : null, { status: r.status, headers: r.headers });
  } catch (e) {
    console.error("[eas] request failed", e);
    return new Response(null, { status: 500 });
  }
}

export const OPTIONS = serve;
export const POST = serve;

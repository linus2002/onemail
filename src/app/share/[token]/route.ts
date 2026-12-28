import type { NextRequest } from "next/server";
import { env } from "@/server/env";

/**
 * Public address of a message link (/share/<token>). The page itself is served by the
 * API route; this short address also works as a sign-in "returnTo" for organization-only links.
 */
export async function GET(_req: NextRequest, ctx: RouteContext<"/share/[token]">) {
  const { token } = await ctx.params;
  // The configured address, not the request's Host header (which a client can set to anything).
  return Response.redirect(new URL(`/api/share/${encodeURIComponent(token)}`, env().APP_ORIGIN), 302);
}

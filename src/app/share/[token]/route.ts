import type { NextRequest } from "next/server";

/**
 * Public address of a message link (/share/<token>). The page itself is served by the
 * API route; this short address also works as a sign-in "returnTo" for organization-only links.
 */
export async function GET(req: NextRequest, ctx: RouteContext<"/share/[token]">) {
  const { token } = await ctx.params;
  return Response.redirect(new URL(`/api/share/${encodeURIComponent(token)}`, req.url), 302);
}

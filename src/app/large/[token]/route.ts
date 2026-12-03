import type { NextRequest } from "next/server";

/** Public address of a large-attachment link (/large/<token>); the page is served by the API route. */
export async function GET(req: NextRequest, ctx: RouteContext<"/large/[token]">) {
  const { token } = await ctx.params;
  return Response.redirect(new URL(`/api/large/${encodeURIComponent(token)}`, req.url), 302);
}

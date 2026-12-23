import { NextResponse, type NextRequest } from "next/server";
import { wellKnownDavRedirect } from "@/server/dav/well-known";

/**
 * Runs only for the CalDAV / CardDAV discovery paths (see matcher). A proxy rather than a route handler because
 * apps send PROPFIND there, which route handlers don't accept; DAV_PUBLIC_URL is read per request (Node.js
 * runtime), so one Docker image works for every install.
 */
export function proxy(req: NextRequest) {
  return wellKnownDavRedirect(req.nextUrl.pathname, process.env.DAV_PUBLIC_URL) ?? NextResponse.next();
}

export const config = {
  matcher: ["/.well-known/caldav", "/.well-known/carddav"],
};

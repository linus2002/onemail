import { cookies } from "next/headers";
import { redirect } from "next/navigation";
import { resolveSession } from "@/server/auth/service";
import { SESSION_COOKIE } from "@/server/api/http";
import MessageWindow from "@/client/mail/MessageWindow";

export const dynamic = "force-dynamic";

/** A message in its own window ("Open in new window"). */
export default async function MessagePage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const user = await resolveSession((await cookies()).get(SESSION_COOKIE)?.value);
  if (!user) {
    // Back to this window after signing in.
    const q = new URLSearchParams();
    for (const [k, v] of Object.entries(await searchParams)) for (const x of Array.isArray(v) ? v : v === undefined ? [] : [v]) q.append(k, x);
    redirect(`/login?returnTo=${encodeURIComponent(`/mail/message${q.size ? `?${q}` : ""}`)}`);
  }
  return <MessageWindow />;
}

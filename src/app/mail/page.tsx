import { cookies } from "next/headers";
import { redirect } from "next/navigation";
import { resolveSession } from "@/server/auth/service";
import { SESSION_COOKIE } from "@/server/api/http";
import MailApp from "@/client/mail/MailApp";

export const dynamic = "force-dynamic";

export default async function MailPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const user = await resolveSession((await cookies()).get(SESSION_COOKIE)?.value);
  if (!user) {
    // Keep the folder / message / search in the address (see MailApp's URL state) through sign-in.
    const q = new URLSearchParams();
    for (const [k, v] of Object.entries(await searchParams)) for (const x of Array.isArray(v) ? v : v === undefined ? [] : [v]) q.append(k, x);
    redirect(q.size ? `/login?returnTo=${encodeURIComponent(`/mail?${q}`)}` : "/login");
  }
  return <MailApp />;
}

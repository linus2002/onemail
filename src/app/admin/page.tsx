import { cookies } from "next/headers";
import { redirect } from "next/navigation";
import { resolveSession } from "@/server/auth/service";
import { SESSION_COOKIE } from "@/server/api/http";
import { adminContext } from "@/server/admin/admin";
import AdminApp from "@/client/admin/AdminApp";

export const dynamic = "force-dynamic";

export default async function AdminPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const user = await resolveSession((await cookies()).get(SESSION_COOKIE)?.value);
  if (!user) {
    // Come back to the same admin section after signing in.
    const q = new URLSearchParams();
    for (const [k, v] of Object.entries(await searchParams)) for (const x of Array.isArray(v) ? v : v === undefined ? [] : [v]) q.append(k, x);
    const here = `/admin${q.size ? `?${q}` : ""}`;
    redirect(`/login?returnTo=${encodeURIComponent(here)}`);
  }
  const ok = await adminContext(user.userId).then(() => true, () => false);
  if (!ok) redirect("/mail");
  return <AdminApp />;
}

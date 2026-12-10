import { cookies } from "next/headers";
import { redirect } from "next/navigation";
import { resolveSession } from "@/server/auth/service";
import { SESSION_COOKIE } from "@/server/api/http";
import LoginForm from "./LoginForm";

export const dynamic = "force-dynamic";

/** Same-site paths only (as in LoginForm). */
const safeReturnTo = (p: string | undefined) => (p && /^\/(?![/\\])/.test(p) && !p.startsWith("/api/") ? p : "/mail");
const one = (v: string | string[] | undefined) => (Array.isArray(v) ? v[0] : v);

/** Someone already signed in goes on to Mail (or where they were headed), unless they're adding another account (?add=1). */
export default async function LoginPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const q = await searchParams;
  if (one(q.add) !== "1") {
    const user = await resolveSession((await cookies()).get(SESSION_COOKIE)?.value, { touch: false });
    if (user) redirect(safeReturnTo(one(q.returnTo)));
  }
  return <LoginForm />;
}

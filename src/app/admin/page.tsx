import { cookies } from "next/headers";
import { redirect } from "next/navigation";
import { resolveSession } from "@/server/auth/service";
import { SESSION_COOKIE } from "@/server/api/http";
import { adminContext } from "@/server/admin/admin";
import AdminApp from "@/client/admin/AdminApp";

export const dynamic = "force-dynamic";

export default async function AdminPage() {
  const user = await resolveSession((await cookies()).get(SESSION_COOKIE)?.value);
  if (!user) redirect("/login");
  const ok = await adminContext(user.userId).then(() => true, () => false);
  if (!ok) redirect("/mail");
  return <AdminApp />;
}

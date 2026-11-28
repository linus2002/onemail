import { cookies } from "next/headers";
import { redirect } from "next/navigation";
import { resolveSession } from "@/server/auth/service";
import { SESSION_COOKIE } from "@/server/api/http";
import MailApp from "@/client/mail/MailApp";

export const dynamic = "force-dynamic";

export default async function MailPage() {
  const user = await resolveSession((await cookies()).get(SESSION_COOKIE)?.value);
  if (!user) redirect("/login");
  return <MailApp />;
}

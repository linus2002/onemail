import { cookies } from "next/headers";
import { redirect } from "next/navigation";
import { resolveSession } from "@/server/auth/service";
import { SESSION_COOKIE } from "@/server/api/http";
import MessageWindow from "@/client/mail/MessageWindow";

export const dynamic = "force-dynamic";

/** A message in its own window ("Open in new window"). */
export default async function MessagePage() {
  const user = await resolveSession((await cookies()).get(SESSION_COOKIE)?.value);
  if (!user) redirect("/login");
  return <MessageWindow />;
}

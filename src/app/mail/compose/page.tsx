import { cookies } from "next/headers";
import { redirect } from "next/navigation";
import { resolveSession } from "@/server/auth/service";
import { SESSION_COOKIE } from "@/server/api/http";
import ComposeWindow from "@/client/mail/ComposeWindow";

export const dynamic = "force-dynamic";

/** The composer in its own window ("Pop out"). */
export default async function ComposePage() {
  const user = await resolveSession((await cookies()).get(SESSION_COOKIE)?.value);
  if (!user) redirect("/login");
  return <ComposeWindow />;
}

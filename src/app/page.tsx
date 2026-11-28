import { cookies } from "next/headers";
import { redirect } from "next/navigation";
import { resolveSession } from "@/server/auth/service";
import { SESSION_COOKIE } from "@/server/api/http";

export const dynamic = "force-dynamic";

export default async function Home() {
  const user = await resolveSession((await cookies()).get(SESSION_COOKIE)?.value);
  redirect(user ? "/mail" : "/login");
}

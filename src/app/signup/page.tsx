import { cookies } from "next/headers";
import { redirect } from "next/navigation";
import { resolveSession } from "@/server/auth/service";
import { SESSION_COOKIE } from "@/server/api/http";
import SignupForm from "./SignupForm";

export const dynamic = "force-dynamic";

/** Someone already signed in goes on to Mail, unless they're adding another account (?add=1). */
export default async function SignupPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const add = (await searchParams).add;
  if ((Array.isArray(add) ? add[0] : add) !== "1") {
    const user = await resolveSession((await cookies()).get(SESSION_COOKIE)?.value, { touch: false });
    if (user) redirect("/mail");
  }
  return <SignupForm />;
}

/**
 * Personal signatures keep {{fields}} (e.g. a designed one's {{email}}); the composer fills them in when it puts
 * the signature in, from the person's current details and the address the message is sent from.
 */
import { api } from "../api";
import { fillTemplate, profileFields, withoutDesign, type Profile } from "../../lib/signature-fill";

/** The signed-in person's details, or null when they can't be loaded (the signature is then put in as it is). */
export async function loadSignatureProfile(): Promise<Profile | null> {
  try {
    const [me, p] = await Promise.all([
      api<{ user: { displayName: string } }>("me"),
      api<{ jobTitle?: string | null; department?: string | null; mobilePhone?: string | null; officePhone?: string | null; company?: string | null }>("me/profile").catch(() => null),
    ]);
    return profileFields({ ...p, displayName: me.user.displayName }, "");
  } catch { return null; }
}

/** A personal signature as put in a message sent from `from`. */
export const fillPersonalSignature = (html: string, profile: Profile | null, from: string) => (profile ? fillTemplate(html, { ...profile, email: from }) : withoutDesign(html));

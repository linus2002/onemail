/**
 * Telling the organization's super admin about a sensitive change another administrator made (where the
 * organization's mail is copied to, where directory passwords are checked, a domain taken over): a notification in
 * the app and an email to their own address, so a change made behind their back is noticed.
 *
 * The in-app notification keeps the fixed English text (with values), which client/apps/server-messages.ts
 * PATTERNS translates when shown. The email can't be translated later, so it is written in each super admin's
 * interface language here (as push-text.ts does for pushes); the few texts are kept on their own below.
 */
import { and, eq } from "drizzle-orm";
import { getDb, schema } from "../db";
import { publish } from "../platform/realtime";
import { queueAccountEmail } from "../auth/recovery";
import { pushLanguage } from "../platform/push-text";
import { getPreferencesMany } from "../settings/preferences";
import type { Lang } from "../../lib/languages";

type Tr = Record<Exclude<Lang, "en">, string>;
type Text = { en: string } & Tr;

const AN_ADMIN: Text = { en: "an administrator", es: "un administrador", fr: "un administrateur", de: "ein Administrator", pt: "um administrador", fil: "isang administrator" };

/** Each alert: title and body, English first (the in-app text and the catalog key), then the other languages. */
const TEMPLATES = {
  journalOn: {
    title: { en: "Journaling now sends a copy of the organization's mail to {address}", es: "El registro en diario ahora envía una copia del correo de la organización a {address}", fr: "La journalisation envoie désormais une copie du courrier de l'organisation à {address}", de: "Die Journalisierung sendet jetzt eine Kopie der E-Mails der Organisation an {address}", pt: "O registro em diário agora envia uma cópia dos e-mails da organização para {address}", fil: "Nagpapadala na ngayon ang journaling ng kopya ng mail ng organisasyon sa {address}" },
    body: { en: "Changed by {name}. If you didn't expect this, turn journaling off in Admin console → Retention.", es: "Cambiado por {name}. Si no lo esperabas, desactiva el registro en diario en Consola de administración → Retención.", fr: "Modifié par {name}. Si vous ne vous y attendiez pas, désactivez la journalisation dans Console d'administration → Rétention.", de: "Geändert von {name}. Wenn Sie das nicht erwartet haben, schalten Sie die Journalisierung unter Admin-Konsole → Aufbewahrung aus.", pt: "Alterado por {name}. Se você não esperava isso, desative o registro em diário em Console de administração → Retenção.", fil: "Binago ni {name}. Kung hindi mo ito inaasahan, i-off ang journaling sa Admin console → Retention." },
  },
  journalOff: {
    title: { en: "Journaling was turned off (it sent copies to {address})", es: "Se desactivó el registro en diario (enviaba copias a {address})", fr: "La journalisation a été désactivée (elle envoyait des copies à {address})", de: "Die Journalisierung wurde ausgeschaltet (sie hat Kopien an {address} gesendet)", pt: "O registro em diário foi desativado (enviava cópias para {address})", fil: "Na-off ang journaling (nagpapadala ito ng mga kopya sa {address})" },
    body: { en: "Changed by {name}.", es: "Cambiado por {name}.", fr: "Modifié par {name}.", de: "Geändert von {name}.", pt: "Alterado por {name}.", fil: "Binago ni {name}." },
  },
  directoryServer: {
    title: { en: "Directory sync now uses the server {url}", es: "La sincronización de directorio ahora usa el servidor {url}", fr: "La synchronisation d'annuaire utilise désormais le serveur {url}", de: "Die Verzeichnissynchronisierung verwendet jetzt den Server {url}", pt: "A sincronização de diretório agora usa o servidor {url}", fil: "Ginagamit na ngayon ng directory sync ang server na {url}" },
    body: { en: "Changed by {name}. People's passwords are checked against this server. If you didn't expect this, review Admin console → Directory sync.", es: "Cambiado por {name}. Las contraseñas de las personas se comprueban con este servidor. Si no lo esperabas, revisa Consola de administración → Sincronización de directorio.", fr: "Modifié par {name}. Les mots de passe des personnes sont vérifiés auprès de ce serveur. Si vous ne vous y attendiez pas, vérifiez Console d'administration → Synchronisation d'annuaire.", de: "Geändert von {name}. Die Passwörter der Personen werden mit diesem Server geprüft. Wenn Sie das nicht erwartet haben, prüfen Sie Admin-Konsole → Verzeichnissynchronisierung.", pt: "Alterado por {name}. As senhas das pessoas são verificadas neste servidor. Se você não esperava isso, revise Console de administração → Sincronização de diretório.", fil: "Binago ni {name}. Sinusuri ang mga password ng mga tao sa server na ito. Kung hindi mo ito inaasahan, tingnan ang Admin console → Directory sync." },
  },
  directorySettings: {
    title: { en: "Directory sync settings were changed: {changes}", es: "Se cambió la configuración de la sincronización de directorio: {changes}", fr: "Les paramètres de synchronisation d'annuaire ont été modifiés : {changes}", de: "Die Einstellungen der Verzeichnissynchronisierung wurden geändert: {changes}", pt: "As configurações da sincronização de diretório foram alteradas: {changes}", fil: "Binago ang mga setting ng directory sync: {changes}" },
    body: { en: "Changed by {name}. These settings decide who gets an account and which accounts the directory controls. If you didn't expect this, review Admin console → Directory sync.", es: "Cambiado por {name}. Esta configuración decide quién obtiene una cuenta y qué cuentas controla el directorio. Si no lo esperabas, revisa Consola de administración → Sincronización de directorio.", fr: "Modifié par {name}. Ces paramètres déterminent qui obtient un compte et quels comptes l'annuaire contrôle. Si vous ne vous y attendiez pas, vérifiez Console d'administration → Synchronisation d'annuaire.", de: "Geändert von {name}. Diese Einstellungen bestimmen, wer ein Konto erhält und welche Konten das Verzeichnis steuert. Wenn Sie das nicht erwartet haben, prüfen Sie Admin-Konsole → Verzeichnissynchronisierung.", pt: "Alterado por {name}. Essas configurações decidem quem recebe uma conta e quais contas o diretório controla. Se você não esperava isso, revise Console de administração → Sincronização de diretório.", fil: "Binago ni {name}. Ang mga setting na ito ang nagpapasya kung sino ang may account at aling mga account ang kontrolado ng directory. Kung hindi mo ito inaasahan, tingnan ang Admin console → Directory sync." },
  },
  domainClaimed: {
    title: { en: "Another organization proved it owns {domain} and took it over", es: "Otra organización demostró que es propietaria de {domain} y lo tomó", fr: "Une autre organisation a prouvé qu'elle possède {domain} et l'a repris", de: "Eine andere Organisation hat nachgewiesen, dass ihr {domain} gehört, und hat die Domain übernommen", pt: "Outra organização comprovou que é dona de {domain} e assumiu o domínio", fil: "Napatunayan ng ibang organisasyon na pag-aari nila ang {domain} at kinuha nila ito" },
    body: { en: "Your organization never verified {domain}. Its addresses, including people's sign-in addresses, were moved to {placeholder} (same names before the @). Review Admin console → Domains.", es: "Tu organización nunca verificó {domain}. Sus direcciones, incluidas las de inicio de sesión de las personas, se movieron a {placeholder} (con los mismos nombres antes de la @). Revisa Consola de administración → Dominios.", fr: "Votre organisation n'a jamais vérifié {domain}. Ses adresses, y compris les adresses de connexion des personnes, ont été déplacées vers {placeholder} (mêmes noms avant le @). Vérifiez Console d'administration → Domaines.", de: "Ihre Organisation hat {domain} nie verifiziert. Die Adressen darauf, auch die Anmeldeadressen der Personen, wurden nach {placeholder} verschoben (gleiche Namen vor dem @). Prüfen Sie Admin-Konsole → Domains.", pt: "Sua organização nunca verificou {domain}. Os endereços dele, incluindo os endereços de login das pessoas, foram movidos para {placeholder} (os mesmos nomes antes do @). Revise Console de administração → Domínios.", fil: "Hindi kailanman na-verify ng iyong organisasyon ang {domain}. Inilipat ang mga address nito, kasama ang mga sign-in address ng mga tao, sa {placeholder} (pareho ang mga pangalan bago ang @). Tingnan ang Admin console → Domains." },
  },
} as const satisfies Record<string, { title: Text; body: Text }>;
export type AlertTemplate = keyof typeof TEMPLATES;

/** Names of directory settings, for directorySettings {changes}. */
export const DIRECTORY_CHANGE_LABELS = {
  enabled: { en: "automatic sync turned on", es: "sincronización automática activada", fr: "synchronisation automatique activée", de: "automatische Synchronisierung eingeschaltet", pt: "sincronização automática ativada", fil: "na-on ang awtomatikong sync" },
  linkExisting: { en: "linking existing accounts turned on", es: "vinculación de cuentas existentes activada", fr: "liaison des comptes existants activée", de: "Verknüpfen bestehender Konten eingeschaltet", pt: "vinculação de contas existentes ativada", fil: "na-on ang pag-link ng mga kasalukuyang account" },
  baseDn: { en: "base DN", es: "DN base", fr: "DN de base", de: "Basis-DN", pt: "DN base", fil: "base DN" },
  userFilter: { en: "user filter", es: "filtro de usuarios", fr: "filtre des utilisateurs", de: "Benutzerfilter", pt: "filtro de usuários", fil: "filter ng user" },
  attributes: { en: "attributes", es: "atributos", fr: "attributs", de: "Attribute", pt: "atributos", fil: "mga attribute" },
} as const satisfies Record<string, Text>;
export type DirectoryChange = keyof typeof DIRECTORY_CHANGE_LABELS;

const fill = (text: string, values: Record<string, string>) => text.replace(/\{(\w+)\}/g, (m, k: string) => values[k] ?? m);
const inLang = (t: Text, lang: Lang) => (lang === "en" ? t.en : t[lang]);

type Alert = { kind: string; actorUserId?: string | null } & (
  | { template: AlertTemplate; values?: Record<string, string>; changes?: DirectoryChange[] }
  | { title: string; body: string }
);

/** Renders an alert in one language; {name} is whoever made the change, {changes} the list of DirectoryChange. */
function render(a: Alert, lang: Lang, actor: { displayName: string; email: string } | null) {
  if (!("template" in a)) return { title: a.title, body: a.body };
  const t = TEMPLATES[a.template];
  const values = {
    ...a.values,
    name: actor ? `${actor.displayName} <${actor.email}>` : inLang(AN_ADMIN, lang),
    changes: (a.changes ?? []).map((c) => inLang(DIRECTORY_CHANGE_LABELS[c], lang)).join(", "),
  };
  return { title: fill(inLang(t.title, lang), values), body: fill(inLang(t.body, lang), values) };
}

export async function alertSuperAdmins(orgId: string, a: Alert) {
  const db = getDb();
  const supers = await db.select({ userId: schema.users.id, email: schema.users.email }).from(schema.orgMembers)
    .innerJoin(schema.users, eq(schema.users.id, schema.orgMembers.userId))
    .where(and(eq(schema.orgMembers.orgId, orgId), eq(schema.orgMembers.role, "super_admin"), eq(schema.orgMembers.status, "active")));
  const actor = a.actorUserId ? (await db.query.users.findFirst({ where: eq(schema.users.id, a.actorUserId), columns: { displayName: true, email: true } })) ?? null : null;
  const prefs = await getPreferencesMany(supers.map((s) => s.userId));
  const english = render(a, "en", actor);
  for (const s of supers) {
    await db.insert(schema.notifications).values({ userId: s.userId, kind: a.kind, title: english.title, body: english.body, link: null });
    await publish({ type: "notification", userId: s.userId, title: english.title }).catch(() => undefined);
    // Their own change: the notification is enough.
    if (s.userId === a.actorUserId) continue;
    const mail = render(a, pushLanguage(prefs.get(s.userId)?.region), actor);
    await queueAccountEmail(orgId, s.email, mail.title, [mail.title, "", mail.body]).catch((e: unknown) => console.error("[super-alert] email failed:", e));
  }
}

/** The display name and address of whoever made a change, for alert texts (English; see alertSuperAdmins templates). */
export async function actorLabel(userId: string): Promise<string> {
  const u = await getDb().query.users.findFirst({ where: eq(schema.users.id, userId), columns: { displayName: true, email: true } });
  return u ? `${u.displayName} <${u.email}>` : AN_ADMIN.en;
}

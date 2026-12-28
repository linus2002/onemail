/**
 * The few words a push notification writes itself ("New message", "(no subject)"), in the recipient's interface
 * language. The interface catalogs live in the browser bundle (client/i18n), so the handful needed here are kept
 * on their own. Brand names and the sender / subject of the message are never translated.
 */
import { isLang, pickLanguage, type Lang } from "../../lib/languages";

const TEXT = {
  "New message": { es: "Mensaje nuevo", fr: "Nouveau message", de: "Neue Nachricht", pt: "Nova mensagem", fil: "Bagong mensahe" },
  "(no subject)": { es: "(sin asunto)", fr: "(sans objet)", de: "(kein Betreff)", pt: "(sem assunto)", fil: "(walang paksa)" },
} as const satisfies Record<string, Record<Exclude<Lang, "en">, string>>;

export type PushText = keyof typeof TEXT;

/**
 * The language to write in: the chosen interface language; with "auto" (follow the browser, which the server
 * can't see) the language of the chosen region format, else English.
 */
export function pushLanguage(region: { language?: string; locale?: string } | undefined): Lang {
  const lang = region?.language;
  if (lang && lang !== "auto" && isLang(lang)) return lang;
  const locale = region?.locale;
  return locale && locale !== "auto" ? pickLanguage([locale]) : "en";
}

export const pushText = (lang: Lang, key: PushText): string => (lang === "en" ? key : TEXT[key][lang]);

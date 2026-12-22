/** Languages the interface is translated into (client/i18n). Shared so the server can validate the preference. */
export const LANGUAGES = [
  { code: "en", name: "English" },
  { code: "es", name: "Español" },
  { code: "fr", name: "Français" },
  { code: "de", name: "Deutsch" },
  { code: "pt", name: "Português" },
  { code: "fil", name: "Filipino" },
] as const;

export type Lang = (typeof LANGUAGES)[number]["code"];

export const isLang = (v: unknown): v is Lang => LANGUAGES.some((l) => l.code === v);

/** The first supported language in a browser's list ("es-MX" → es, "tl" → fil), else English. */
export function pickLanguage(preferred: readonly string[]): Lang {
  for (const tag of preferred) {
    const base = tag.toLowerCase().split(/[-_]/)[0];
    const code = base === "tl" ? "fil" : base;
    if (isLang(code)) return code;
  }
  return "en";
}

/** Languages an email can be translated into (AI help). Only names from this list reach the model. */
export const TRANSLATE_LANGUAGES = ["English", "Español", "Français", "Deutsch", "Português", "Filipino", "Italiano", "Nederlands", "Polski", "Русский", "Türkçe", "العربية", "हिन्दी", "Bahasa Indonesia", "Tiếng Việt", "ไทย", "中文", "日本語", "한국어"] as const;

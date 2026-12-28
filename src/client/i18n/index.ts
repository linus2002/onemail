"use client";
/**
 * Interface language. Text is looked up by its English wording (t("Move to {name}", { name })), so
 * anything not translated yet shows in English instead of a key. The choice comes from
 * Settings → Language & region ("auto" follows the browser) and is remembered on this device, so the
 * sign-in page uses it too.
 *
 * Components rendered on the server (sign-in, sign-up) use useT(): it renders English first, like the
 * server did, then switches, so hydration matches. Everything else can call t() directly; it re-renders
 * when the preferences that set the language change.
 */
import { useCallback, useSyncExternalStore } from "react";
import { isLang, pickLanguage, type Lang } from "../../lib/languages";
import es from "./es";
import fr from "./fr";
import de from "./de";
import pt from "./pt";
import fil from "./fil";

export { LANGUAGES, type Lang } from "../../lib/languages";

import { AREAS } from "./areas";

/**
 * The core catalogs (es.ts …) plus one file per area of the interface (areas/*.ts: calendar, admin …), each
 * holding all five languages for its own texts. Areas may repeat a core text; the core wording wins.
 */
type Catalog = Record<string, string>;
const merge = (lang: Exclude<Lang, "en">, core: Catalog): Catalog => Object.assign({}, ...AREAS.map((a) => a[lang]), core);
export const CATALOGS: Record<Exclude<Lang, "en">, Catalog> = { es: merge("es", es), fr: merge("fr", fr), de: merge("de", de), pt: merge("pt", pt), fil: merge("fil", fil) };
const STORE = "rm.lang";

const browserLanguages = (): string[] => (typeof navigator === "undefined" ? [] : [...(navigator.languages ?? []), navigator.language].filter(Boolean));

/** "auto" (or nothing) means the browser's language. */
export function resolveLanguage(pref: string | null | undefined): Lang {
  return pref && pref !== "auto" && isLang(pref) ? pref : pickLanguage(browserLanguages());
}

let current: Lang = "en";
if (typeof window !== "undefined") {
  let saved: string | null = null;
  try { saved = localStorage.getItem(STORE); } catch { /* storage unavailable */ }
  current = resolveLanguage(saved);
}
const listeners = new Set<() => void>();

/** Applies the Language & region choice. Listeners hear about it after the current render. */
export function setLanguage(pref: string | null | undefined) {
  const next = resolveLanguage(pref);
  try { localStorage.setItem(STORE, pref && isLang(pref) ? pref : "auto"); } catch { /* storage unavailable */ }
  if (typeof document !== "undefined") document.documentElement.lang = next;
  if (next === current) return;
  current = next;
  queueMicrotask(() => listeners.forEach((l) => l()));
}

export const language = () => current;

const fill = (s: string, vars?: Record<string, string | number>) => (vars ? s.replace(/\{(\w+)\}/g, (m, k: string) => (k in vars ? String(vars[k]) : m)) : s);

/**
 * Recent translations mapped back to their English wording, so code that is handed already-translated text
 * (askConfirm reading "Delete …?" to pick a red Delete button) can still tell what it says. Kept small: only
 * the latest few hundred texts, which always includes one translated a moment ago.
 */
const ENGLISH_OF = new Map<string, string>();
const ENGLISH_KEEP = 400;
function remember(out: string, en: string) {
  if (out === en) return;
  ENGLISH_OF.delete(out);
  ENGLISH_OF.set(out, en);
  if (ENGLISH_OF.size > ENGLISH_KEEP) ENGLISH_OF.delete(ENGLISH_OF.keys().next().value!);
}

/**
 * The English wording of a text translated recently, or of one that starts with such a text followed by a line break
 * (the `${t("…")}\n\n…` pattern: a translated sentence with details appended). Text merely sharing a beginning with
 * a translation doesn't count. Undefined when the text isn't a recent translation, e.g. already English.
 */
export function englishOf(text: string): string | undefined {
  const exact = ENGLISH_OF.get(text);
  if (exact !== undefined) return exact;
  let best = "";
  for (const k of ENGLISH_OF.keys()) if (k.length > best.length && k.length >= 12 && text.startsWith(k) && text.charAt(k.length) === "\n") best = k;
  return best ? ENGLISH_OF.get(best)! + text.slice(best.length) : undefined;
}

export function translate(lang: Lang, key: string, vars?: Record<string, string | number>): string {
  if (lang === "en") return fill(key, vars);
  const out = fill(CATALOGS[lang][key] ?? key, vars);
  remember(out, fill(key, vars));
  return out;
}

/** Text in the current language. */
export const t = (key: string, vars?: Record<string, string | number>) => translate(current, key, vars);

/** A system folder's name in the current language (keys "folder.<kind>"); folders people named keep their name. */
export const folderLabel = (f: { kind: string; name: string }) => (f.kind === "custom" || current === "en" ? f.name : CATALOGS[current][`folder.${f.kind}`] ?? f.name);

const subscribe = (l: () => void) => { listeners.add(l); return () => { listeners.delete(l); }; };

export function useLanguage(): Lang {
  return useSyncExternalStore(subscribe, () => current, () => "en");
}

/** t() for components the server renders too (English until hydrated). */
export function useT() {
  const lang = useLanguage();
  return useCallback((key: string, vars?: Record<string, string | number>) => translate(lang, key, vars), [lang]);
}

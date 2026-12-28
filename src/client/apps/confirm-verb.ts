/**
 * How askConfirm labels and colours its OK button. The meaning is read from the English wording of the question,
 * which askConfirm gets back from the translation it was given (englishOf), so a Spanish "¿Eliminar …?" still gets
 * a red "Eliminar" button that doesn't take a stray Enter.
 */
import { englishOf } from "../i18n";

const VERBS = ["Delete", "Move", "Make", "Remove", "Permanently delete", "Empty", "Revoke", "Disconnect", "Stop", "Turn off", "Turn the", "Suspend", "Close", "Reset", "Release", "Leave", "Cancel the", "Clear", "Sign out", "Run"];
const DANGER = /^(Delete|Remove|Permanently|Empty|Revoke|Disconnect|Suspend|Reset|Clear)\b/;

/**
 * The English OK label (still to be translated) and whether the confirm is destructive. Explicit `ok` / `danger`
 * win; otherwise both follow the question's leading verb ("Delete …?" → a red "Delete").
 */
export function confirmButton(message: string, opts: { ok?: string; danger?: boolean } = {}): { ok: string; danger: boolean } {
  const en = englishOf(message) ?? message;
  const verb = VERBS.filter((v) => en.startsWith(v + " ")).sort((a, b) => b.length - a.length)[0];
  return { ok: opts.ok ?? (verb && !verb.endsWith(" the") ? verb : "OK"), danger: opts.danger ?? DANGER.test(en) };
}

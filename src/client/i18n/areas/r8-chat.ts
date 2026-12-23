import type { AreaCatalog } from ".";

/** Texts added by the eighth December 2026 audit (chat, polls and smart views). Each row: English (the key), then es, fr, de, pt, fil. */
const ROWS: [string, string, string, string, string, string][] = [
  ["Type at least 3 characters to search messages too.", "Escribe al menos 3 caracteres para buscar también en los mensajes.", "Saisissez au moins 3 caractères pour rechercher aussi dans les messages.", "Geben Sie mindestens 3 Zeichen ein, um auch Nachrichten zu durchsuchen.", "Digite pelo menos 3 caracteres para pesquisar também nas mensagens.", "Mag-type ng hindi bababa sa 3 character para maghanap din sa mga mensahe."],
];

const pick = (i: number) => Object.fromEntries(ROWS.map((r) => [r[0], r[i]!]));
const area: AreaCatalog = { es: pick(1), fr: pick(2), de: pick(3), pt: pick(4), fil: pick(5) };
export default area;

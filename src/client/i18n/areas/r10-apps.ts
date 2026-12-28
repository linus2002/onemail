import type { AreaCatalog } from ".";

/** Texts added by the tenth December 2026 audit (mail screens and calendar). Each row: English (the key), then es, fr, de, pt, fil. */
const ROWS: [string, string, string, string, string, string][] = [
  ["You have text from {when} that wasn't saved because this note was changed elsewhere.",
    "Tienes texto del {when} que no se guardó porque esta nota se cambió en otro lugar.",
    "Vous avez du texte du {when} qui n'a pas été enregistré, car cette note a été modifiée ailleurs.",
    "Sie haben Text vom {when}, der nicht gespeichert wurde, weil diese Notiz an anderer Stelle geändert wurde.",
    "Você tem um texto de {when} que não foi salvo porque esta nota foi alterada em outro lugar.",
    "May text ka mula {when} na hindi na-save dahil binago ang note na ito sa ibang lugar."],
  ["Restore my text", "Restaurar mi texto", "Restaurer mon texte", "Meinen Text wiederherstellen", "Restaurar meu texto", "Ibalik ang text ko"],
  ["Discard it", "Descartarlo", "L'ignorer", "Verwerfen", "Descartar", "Itapon ito"],
];

const pick = (i: number) => Object.fromEntries(ROWS.map((r) => [r[0], r[i]!]));
const area: AreaCatalog = { es: pick(1), fr: pick(2), de: pick(3), pt: pick(4), fil: pick(5) };
export default area;

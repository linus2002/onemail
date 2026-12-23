import type { AreaCatalog } from ".";

/** Texts added by the eighth December 2026 audit (attachment previews). Each row: English (the key), then es, fr, de, pt, fil. */
const ROWS: [string, string, string, string, string, string][] = [
  ["Many previews are being prepared right now. Try again in a moment.",
    "Se están preparando muchas vistas previas en este momento. Vuelve a intentarlo en un momento.",
    "De nombreux aperçus sont en cours de préparation. Réessayez dans un instant.",
    "Gerade werden viele Vorschauen vorbereitet. Versuchen Sie es gleich noch einmal.",
    "Muitas pré-visualizações estão sendo preparadas agora. Tente de novo daqui a pouco.",
    "Maraming preview ang inihahanda ngayon. Subukang muli maya-maya."],
  ["This list's position marker isn't valid. Load the list again.",
    "El marcador de posición de esta lista no es válido. Vuelve a cargar la lista.",
    "Le repère de position de cette liste n'est pas valide. Rechargez la liste.",
    "Die Positionsmarke dieser Liste ist ungültig. Laden Sie die Liste neu.",
    "O marcador de posição desta lista não é válido. Carregue a lista de novo.",
    "Hindi wasto ang position marker ng listahang ito. I-load muli ang listahan."],
];

const pick = (i: number) => Object.fromEntries(ROWS.map((r) => [r[0], r[i]!]));
const area: AreaCatalog = { es: pick(1), fr: pick(2), de: pick(3), pt: pick(4), fil: pick(5) };
export default area;

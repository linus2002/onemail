import type { AreaCatalog } from ".";

/** Texts added by the eighth December 2026 audit (reader, quick reply and AI). Each row: English (the key), then es, fr, de, pt, fil. */
const ROWS: [string, string, string, string, string, string][] = [
  ["Signed or encrypted messages aren't sent to the AI service.",
    "Los mensajes firmados o cifrados no se envían al servicio de IA.",
    "Les messages signés ou chiffrés ne sont pas envoyés au service d’IA.",
    "Signierte oder verschlüsselte Nachrichten werden nicht an den KI-Dienst gesendet.",
    "Mensagens assinadas ou criptografadas não são enviadas ao serviço de IA.",
    "Hindi ipinapadala sa serbisyo ng AI ang mga mensaheng may lagda o naka-encrypt."],
];

const pick = (i: number) => Object.fromEntries(ROWS.map((r) => [r[0], r[i]!]));
const area: AreaCatalog = { es: pick(1), fr: pick(2), de: pick(3), pt: pick(4), fil: pick(5) };
export default area;

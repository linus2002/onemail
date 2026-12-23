import type { AreaCatalog } from ".";

/** Texts added by seventh December 2026 audit (reading mail: quick reply, contact card, emoji, translate). Each row: English (the key), then es, fr, de, pt, fil. */
const ROWS: [string, string, string, string, string, string][] = [
  ["A newer message arrived; your reply will answer it.", "Llegó un mensaje más reciente; tu respuesta contestará a ese.", "Un message plus récent est arrivé ; votre réponse y répondra.", "Eine neuere Nachricht ist eingegangen; Ihre Antwort bezieht sich auf diese.", "Chegou uma mensagem mais recente; sua resposta vai responder a ela.", "May dumating na mas bagong mensahe; iyon ang sasagutin ng reply mo."],
  ["Reply in full editor", "Responder en el editor completo", "Répondre dans l’éditeur complet", "Im vollständigen Editor antworten", "Responder no editor completo", "Mag-reply sa buong editor"],
  ["The translation was cut short. Only the first part is shown.", "La traducción quedó incompleta. Solo se muestra la primera parte.", "La traduction a été interrompue. Seule la première partie est affichée.", "Die Übersetzung wurde abgebrochen. Nur der erste Teil wird angezeigt.", "A tradução foi interrompida. Só a primeira parte é mostrada.", "Naputol ang pagsasalin. Ang unang bahagi lang ang ipinapakita."],
  ["This message is long: only its first part was translated.", "Este mensaje es largo: solo se tradujo la primera parte.", "Ce message est long : seule sa première partie a été traduite.", "Diese Nachricht ist lang: Nur ihr erster Teil wurde übersetzt.", "Esta mensagem é longa: só a primeira parte foi traduzida.", "Mahaba ang mensaheng ito: ang unang bahagi lang nito ang naisalin."],
];

const pick = (i: number) => Object.fromEntries(ROWS.map((r) => [r[0], r[i]!]));
const area: AreaCatalog = { es: pick(1), fr: pick(2), de: pick(3), pt: pick(4), fil: pick(5) };
export default area;

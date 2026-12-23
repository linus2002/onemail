import type { AreaCatalog } from ".";

/** Texts added by seventh December 2026 audit (chat and Streams polls). Each row: English (the key), then es, fr, de, pt, fil. */
const ROWS: [string, string, string, string, string, string][] = [
  // ---- chat
  ["{name} reacted with {emoji}", "{name} reaccionó con {emoji}", "{name} a réagi avec {emoji}", "{name} hat mit {emoji} reagiert", "{name} reagiu com {emoji}", "Nag-react si {name} ng {emoji}"],
  ["Show more", "Mostrar más", "Afficher plus", "Mehr anzeigen", "Mostrar mais", "Magpakita pa"],
  ["Load older replies", "Cargar respuestas anteriores", "Charger les réponses plus anciennes", "Ältere Antworten laden", "Carregar respostas anteriores", "I-load ang mas lumang mga sagot"],
  ["You're the last member: leaving deletes this conversation and its history.", "Eres el último miembro: si sales, se eliminarán esta conversación y su historial.", "Vous êtes le dernier membre : en partant, vous supprimez cette conversation et son historique.", "Sie sind das letzte Mitglied: Wenn Sie gehen, werden diese Unterhaltung und ihr Verlauf gelöscht.", "Você é o último membro: ao sair, esta conversa e o histórico dela serão excluídos.", "Ikaw na lang ang natitirang miyembro: kapag umalis ka, mabubura ang usapang ito at ang kasaysayan nito."],
  ["Leave and delete", "Salir y eliminar", "Partir et supprimer", "Verlassen und löschen", "Sair e excluir", "Umalis at burahin"],
  ["You're doing that too often. Wait a moment and try again.", "Lo estás haciendo con demasiada frecuencia. Espera un momento y vuelve a intentarlo.", "Vous faites cela trop souvent. Patientez un instant et réessayez.", "Sie tun das zu häufig. Warten Sie einen Moment und versuchen Sie es erneut.", "Você está fazendo isso com muita frequência. Aguarde um momento e tente novamente.", "Masyadong madalas mo itong ginagawa. Maghintay sandali at subukang muli."],
  ["You've used all the storage for files in chat. Delete messages with files you no longer need first.", "Has usado todo el espacio para archivos del chat. Primero elimina mensajes con archivos que ya no necesites.", "Vous avez utilisé tout l'espace réservé aux fichiers du chat. Supprimez d'abord des messages contenant des fichiers dont vous n'avez plus besoin.", "Sie haben den gesamten Speicherplatz für Dateien im Chat belegt. Löschen Sie zuerst Nachrichten mit Dateien, die Sie nicht mehr benötigen.", "Você usou todo o espaço para arquivos do chat. Exclua primeiro mensagens com arquivos de que não precisa mais.", "Nagamit mo na ang lahat ng storage para sa mga file sa chat. Burahin muna ang mga mensaheng may file na hindi mo na kailangan."],
  // ---- chat: mention notifications (stored in English by the server, matched by client/apps/server-messages.ts)
  ["{name} mentioned you in a direct chat", "{name} te mencionó en un chat directo", "{name} vous a mentionné dans une discussion privée", "{name} hat Sie in einem Direktchat erwähnt", "{name} mencionou você em um chat direto", "Binanggit ka ni {name} sa isang direktang chat"],
  ["{name} mentioned you in a group chat", "{name} te mencionó en un chat de grupo", "{name} vous a mentionné dans une discussion de groupe", "{name} hat Sie in einem Gruppenchat erwähnt", "{name} mencionou você em um chat em grupo", "Binanggit ka ni {name} sa isang group chat"],
  ["{name} mentioned you in #{channel}", "{name} te mencionó en #{channel}", "{name} vous a mentionné dans #{channel}", "{name} hat Sie in #{channel} erwähnt", "{name} mencionou você em #{channel}", "Binanggit ka ni {name} sa #{channel}"],
  ["{name} mentioned you in {group}", "{name} te mencionó en {group}", "{name} vous a mentionné dans {group}", "{name} hat Sie in {group} erwähnt", "{name} mencionou você em {group}", "Binanggit ka ni {name} sa {group}"],
  // ---- Streams polls
  ["1 vote · {pct}%", "1 voto · {pct}%", "1 vote · {pct} %", "1 Stimme · {pct} %", "1 voto · {pct}%", "1 boto · {pct}%"],
];

const pick = (i: number) => Object.fromEntries(ROWS.map((r) => [r[0], r[i]!]));
const area: AreaCatalog = { es: pick(1), fr: pick(2), de: pick(3), pt: pick(4), fil: pick(5) };
export default area;

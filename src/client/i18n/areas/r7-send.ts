import type { AreaCatalog } from ".";

/** Texts added by seventh December 2026 audit (sending and the Outbox). Each row: English (the key), then es, fr, de, pt, fil. */
const ROWS: [string, string, string, string, string, string][] = [
  // Composer: what happens after Send
  ["Queued to send", "En cola para enviar", "En attente d'envoi", "Zum Senden eingereiht", "Na fila para envio", "Nakapila nang ipadala"],
  ["Not sent yet. The server's sending service may be stopped.", "Aún no se ha enviado. Es posible que el servicio de envío del servidor esté detenido.", "Pas encore envoyé. Le service d'envoi du serveur est peut-être arrêté.", "Noch nicht gesendet. Der Sendedienst des Servers ist möglicherweise angehalten.", "Ainda não enviado. O serviço de envio do servidor pode estar parado.", "Hindi pa naipapadala. Maaaring nakahinto ang serbisyo sa pagpapadala ng server."],
  // Outbox rows and the reader
  ["Sends {time}", "Se envía {time}", "Envoi {time}", "Wird {time} gesendet", "Envio {time}", "Ipapadala {time}"],
  ["Sending overdue", "Envío retrasado", "Envoi en retard", "Senden überfällig", "Envio atrasado", "Huli ang pagpapadala"],
  ["Cancel sending", "Cancelar envío", "Annuler l'envoi", "Senden abbrechen", "Cancelar envio", "Kanselahin ang pagpapadala"],
  ["Mail is waiting to be sent: the sending service isn't running. Your administrator has been told.", "El correo está esperando para enviarse: el servicio de envío no está funcionando. Se ha avisado a su administrador.", "Des e-mails attendent d'être envoyés : le service d'envoi ne fonctionne pas. Votre administrateur a été prévenu.", "E-Mails warten auf den Versand: Der Sendedienst läuft nicht. Ihr Administrator wurde benachrichtigt.", "Há e-mails aguardando envio: o serviço de envio não está em execução. Seu administrador foi avisado.", "May mga mail na naghihintay maipadala: hindi tumatakbo ang serbisyo sa pagpapadala. Naabisuhan na ang iyong administrator."],
  // Server messages (client/apps/server-messages.ts)
  ["Outgoing mail is paused by the server; your administrator has been told.", "El servidor ha pausado el correo saliente; se ha avisado a su administrador.", "Le serveur a suspendu l'envoi des e-mails ; votre administrateur a été prévenu.", "Ausgehende E-Mails wurden vom Server angehalten; Ihr Administrator wurde benachrichtigt.", "O servidor pausou os e-mails enviados; seu administrador foi avisado.", "Naka-pause ng server ang papalabas na mail; naabisuhan na ang iyong administrator."],
  ["Sending stopped before it finished. Try sending it again.", "El envío se detuvo antes de terminar. Intente enviarlo de nuevo.", "L'envoi s'est arrêté avant la fin. Essayez de l'envoyer à nouveau.", "Der Versand wurde vor dem Abschluss angehalten. Versuchen Sie es erneut.", "O envio parou antes de terminar. Tente enviar novamente.", "Huminto ang pagpapadala bago matapos. Subukang ipadala ulit."],
  ["This message is already being sent or was sent", "Este mensaje ya se está enviando o ya se envió", "Ce message est déjà en cours d'envoi ou a déjà été envoyé", "Diese Nachricht wird bereits gesendet oder wurde gesendet", "Esta mensagem já está sendo enviada ou já foi enviada", "Ipinapadala na o naipadala na ang mensaheng ito"],
  ["Couldn't send \"{subject}\"", "No se pudo enviar \"{subject}\"", "Impossible d'envoyer « {subject} »", "„{subject}“ konnte nicht gesendet werden", "Não foi possível enviar \"{subject}\"", "Hindi naipadala ang \"{subject}\""],
  ["It is back in Drafts. {message}", "Ha vuelto a Borradores. {message}", "Il est de retour dans Brouillons. {message}", "Sie ist wieder in den Entwürfen. {message}", "Ela voltou para Rascunhos. {message}", "Nasa Mga Draft na ulit ito. {message}"],
];

const pick = (i: number) => Object.fromEntries(ROWS.map((r) => [r[0], r[i]!]));
const area: AreaCatalog = { es: pick(1), fr: pick(2), de: pick(3), pt: pick(4), fil: pick(5) };
export default area;

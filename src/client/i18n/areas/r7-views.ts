import type { AreaCatalog } from ".";

/** Texts added by seventh December 2026 audit (smart views, docs and translations). Each row: English (the key), then es, fr, de, pt, fil. */
const ROWS: [string, string, string, string, string, string][] = [
  ["Mail from {address} won't be sorted into Newsletters or Notifications", "El correo de {address} ya no se clasificará en Boletines ni en Notificaciones", "Les messages de {address} ne seront plus classés dans Newsletters ni dans Notifications", "E-Mails von {address} werden nicht mehr unter Newsletter oder Benachrichtigungen einsortiert", "Os e-mails de {address} não serão mais classificados em Newsletters nem em Notificações", "Hindi na ilalagay sa Mga newsletter o Mga Notification ang mail mula sa {address}"],
  ["Mail from these senders isn't sorted into either view. Removing a sender sorts their new mail again; mail already received stays as it is.", "El correo de estos remitentes no se clasifica en ninguna de las dos vistas. Si quitas un remitente, su correo nuevo se vuelve a clasificar; el correo ya recibido se queda como está.", "Les messages de ces expéditeurs ne sont classés dans aucune des deux vues. Si vous retirez un expéditeur, ses nouveaux messages sont de nouveau classés ; les messages déjà reçus restent tels quels.", "E-Mails dieser Absender werden in keine der beiden Ansichten einsortiert. Wenn Sie einen Absender entfernen, werden seine neuen E-Mails wieder einsortiert; bereits empfangene E-Mails bleiben, wie sie sind.", "Os e-mails desses remetentes não são classificados em nenhuma das duas visualizações. Ao remover um remetente, os novos e-mails dele voltam a ser classificados; os e-mails já recebidos ficam como estão.", "Hindi inilalagay sa alinmang view ang mail mula sa mga nagpadalang ito. Kapag inalis mo ang isang nagpadala, muling aayusin ang bago niyang mail; mananatili ang mail na natanggap na."],
  ["Both views (taken out of Newsletters)", "Ambas vistas (quitado de Boletines)", "Les deux vues (retiré de Newsletters)", "Beide Ansichten (aus Newsletter entfernt)", "As duas visualizações (removido de Newsletters)", "Parehong view (inalis sa Mga newsletter)"],
  ["Both views (taken out of Notifications)", "Ambas vistas (quitado de Notificaciones)", "Les deux vues (retiré de Notifications)", "Beide Ansichten (aus Benachrichtigungen entfernt)", "As duas visualizações (removido de Notificações)", "Parehong view (inalis sa Mga Notification)"],
  ["Success", "Correcto", "Réussi", "Erfolgreich", "Sucesso", "Matagumpay"],
];

const pick = (i: number) => Object.fromEntries(ROWS.map((r) => [r[0], r[i]!]));
const area: AreaCatalog = { es: pick(1), fr: pick(2), de: pick(3), pt: pick(4), fil: pick(5) };
export default area;

import type { AreaCatalog } from ".";

/** UX fixes in mail (tabs, folder rail, reader, notifications, app launcher). Each row: English (the key), then es, fr, de, pt, fil. */
const ROWS: [string, string, string, string, string, string][] = [
  // Folder pane and list
  ["Mark all {n} unread messages in {name} as read?", "¿Marcar como leídos los {n} mensajes no leídos de {name}?", "Marquer les {n} messages non lus de {name} comme lus ?", "Alle {n} ungelesenen Nachrichten in {name} als gelesen markieren?", "Marcar todas as {n} mensagens não lidas em {name} como lidas?", "Markahang nabasa na ang lahat ng {n} hindi pa nababasang mensahe sa {name}?"],
  ["Mailbox: {name}", "Buzón: {name}", "Boîte aux lettres : {name}", "Postfach: {name}", "Caixa de correio: {name}", "Mailbox: {name}"],
  ["Options for {name}", "Opciones de {name}", "Options pour {name}", "Optionen für {name}", "Opções de {name}", "Mga opsyon para sa {name}"],
  ["Tags, views and more", "Etiquetas, vistas y más", "Étiquettes, vues et plus", "Tags, Ansichten und mehr", "Marcadores, visualizações e mais", "Mga tag, view at iba pa"],

  // Tabs
  ["Open tabs", "Pestañas abiertas", "Onglets ouverts", "Geöffnete Tabs", "Abas abertas", "Mga bukas na tab"],
  ["Close {name}", "Cerrar {name}", "Fermer {name}", "{name} schließen", "Fechar {name}", "Isara ang {name}"],
  ["Close tab (Delete)", "Cerrar pestaña (Supr)", "Fermer l'onglet (Suppr)", "Tab schließen (Entf)", "Fechar aba (Delete)", "Isara ang tab (Delete)"],

  // Reader
  ["Delete conversation", "Eliminar conversación", "Supprimer la conversation", "Unterhaltung löschen", "Excluir conversa", "Burahin ang usapan"],
  ["Delete conversation (#)", "Eliminar conversación (#)", "Supprimer la conversation (#)", "Unterhaltung löschen (#)", "Excluir conversa (#)", "Burahin ang usapan (#)"],
  ["Archive conversation", "Archivar conversación", "Archiver la conversation", "Unterhaltung archivieren", "Arquivar conversa", "I-archive ang usapan"],
  ["Archive conversation (e)", "Archivar conversación (e)", "Archiver la conversation (e)", "Unterhaltung archivieren (e)", "Arquivar conversa (e)", "I-archive ang usapan (e)"],
  ["Message from {name}, {time}", "Mensaje de {name}, {time}", "Message de {name}, {time}", "Nachricht von {name}, {time}", "Mensagem de {name}, {time}", "Mensahe mula kay {name}, {time}"],

  // Notifications
  ["Couldn't load older notifications: {error}", "No se pudieron cargar las notificaciones anteriores: {error}", "Impossible de charger les notifications plus anciennes : {error}", "Ältere Benachrichtigungen konnten nicht geladen werden: {error}", "Não foi possível carregar as notificações mais antigas: {error}", "Hindi ma-load ang mga mas lumang notification: {error}"],
  ["Unread ({n})", "No leídas ({n})", "Non lues ({n})", "Ungelesen ({n})", "Não lidas ({n})", "Hindi pa nababasa ({n})"],
  ["Earlier", "Anteriores", "Plus tôt", "Früher", "Anteriores", "Mas maaga"],
  ["Dismiss {name}", "Descartar {name}", "Ignorer {name}", "{name} ausblenden", "Dispensar {name}", "I-dismiss ang {name}"],
  ["Nothing unread.", "No hay nada sin leer.", "Rien de non lu.", "Nichts Ungelesenes.", "Nada não lido.", "Walang hindi pa nababasa."],
  ["No notifications.", "No hay notificaciones.", "Aucune notification.", "Keine Benachrichtigungen.", "Nenhuma notificação.", "Walang notification."],
  ["Show older", "Mostrar anteriores", "Afficher les plus anciennes", "Ältere anzeigen", "Mostrar mais antigas", "Ipakita ang mas luma"],
  ["Clear all notifications?", "¿Borrar todas las notificaciones?", "Effacer toutes les notifications ?", "Alle Benachrichtigungen löschen?", "Limpar todas as notificações?", "I-clear ang lahat ng notification?"],
  ["Clear all", "Borrar todo", "Tout effacer", "Alle löschen", "Limpar tudo", "I-clear lahat"],

  // App launcher
  ["Find an app", "Buscar una aplicación", "Rechercher une application", "App suchen", "Encontrar um aplicativo", "Maghanap ng app"],
  ["Nothing matches “{query}”.", "Nada coincide con «{query}».", "Aucun résultat pour « {query} ».", "Nichts passt zu „{query}“.", "Nada corresponde a “{query}”.", "Walang tumutugma sa “{query}”."],
];

const pick = (i: number) => Object.fromEntries(ROWS.map((r) => [r[0], r[i]!]));
const area: AreaCatalog = { es: pick(1), fr: pick(2), de: pick(3), pt: pick(4), fil: pick(5) };
export default area;

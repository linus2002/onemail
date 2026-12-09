import type { AreaCatalog } from ".";

/** Texts of the mail list and reader toolbars. Each row: English (the key), then es, fr, de, pt, fil. */
const ROWS: [string, string, string, string, string, string][] = [
  ["Add to", "Añadir a", "Ajouter à", "Hinzufügen zu", "Adicionar a", "Idagdag sa"],
  ["Permalink", "Enlace permanente", "Lien permanent", "Permalink", "Link permanente", "Permalink"],
  ["Move to", "Mover a", "Déplacer vers", "Verschieben nach", "Mover para", "Ilipat sa"],
  ["Tag as", "Etiquetar como", "Étiqueter comme", "Taggen als", "Marcar como", "I-tag bilang"],
  ["Has attachments", "Con adjuntos", "Avec pièces jointes", "Mit Anhängen", "Com anexos", "May attachment"],
  ["Flag as", "Marcar con", "Signaler comme", "Markieren als", "Sinalizar como", "I-flag bilang"],
  ["Couldn't copy the link", "No se pudo copiar el enlace", "Impossible de copier le lien", "Der Link konnte nicht kopiert werden", "Não foi possível copiar o link", "Hindi makopya ang link"],
  ["Search across apps", "Buscar en todas las apps", "Rechercher dans toutes les apps", "In allen Apps suchen", "Pesquisar em todos os apps", "Maghanap sa lahat ng app"],
  ["All apps", "Todas las apps", "Toutes les apps", "Alle Apps", "Todos os apps", "Lahat ng app"],
  ["Search {scope}", "Buscar en {scope}", "Rechercher dans {scope}", "{scope} durchsuchen", "Pesquisar em {scope}", "Maghanap sa {scope}"],
  ["Search suggestions", "Sugerencias de búsqueda", "Suggestions de recherche", "Suchvorschläge", "Sugestões de pesquisa", "Mga mungkahi sa paghahanap"],
  ["contains:", "contiene:", "contient :", "enthält:", "contém:", "naglalaman ng:"],
  ["subject:", "asunto:", "objet :", "Betreff:", "assunto:", "paksa:"],
  ["attachment name:", "nombre del adjunto:", "nom de la pièce jointe :", "Anhangname:", "nome do anexo:", "pangalan ng attachment:"],
  ["attachment content:", "contenido del adjunto:", "contenu de la pièce jointe :", "Anhanginhalt:", "conteúdo do anexo:", "nilalaman ng attachment:"],
  ["subject does not contain:", "el asunto no contiene:", "l'objet ne contient pas :", "Betreff enthält nicht:", "o assunto não contém:", "walang ganito sa paksa:"],
  ["email does not contain:", "el correo no contiene:", "le message ne contient pas :", "E-Mail enthält nicht:", "o e-mail não contém:", "walang ganito sa email:"],
  ["from:", "de:", "de :", "von:", "de:", "mula kay:"],
  ["to:", "para:", "à :", "an:", "para:", "para kay:"],
  ["cc:", "cc:", "cc :", "Cc:", "cc:", "cc:"],
  ["bcc:", "cco:", "cci :", "Bcc:", "cco:", "bcc:"],
  ["from does not contain:", "el remitente no contiene:", "l'expéditeur ne contient pas :", "Absender enthält nicht:", "o remetente não contém:", "hindi mula kay:"],
  ["Search results", "Resultados de búsqueda", "Résultats de recherche", "Suchergebnisse", "Resultados da pesquisa", "Mga resulta ng paghahanap"],
  ["Results for “{query}”", "Resultados para «{query}»", "Résultats pour « {query} »", "Ergebnisse für „{query}“", "Resultados para “{query}”", "Mga resulta para sa “{query}”"],
  ["No results", "Sin resultados", "Aucun résultat", "Keine Ergebnisse", "Nenhum resultado", "Walang resulta"],
  ["Nothing matches “{query}” in any app.", "Nada coincide con «{query}» en ninguna app.", "Rien ne correspond à « {query} » dans aucune app.", "Nichts passt zu „{query}“ in irgendeiner App.", "Nada corresponde a “{query}” em nenhum app.", "Walang tumutugma sa “{query}” sa anumang app."],
  ["Sticky notes", "Notas adhesivas", "Notes adhésives", "Haftnotizen", "Notas adesivas", "Mga sticky note"],
  ["New sticky note", "Nueva nota adhesiva", "Nouvelle note adhésive", "Neue Haftnotiz", "Nova nota adesiva", "Bagong sticky note"],
  ["Sticky note", "Nota adhesiva", "Note adhésive", "Haftnotiz", "Nota adesiva", "Sticky note"],
  ["Write a note…", "Escribe una nota…", "Écrivez une note…", "Notiz schreiben…", "Escreva uma nota…", "Sumulat ng tala…"],
  ["Jot down quick reminders here. They're saved to your Notes.", "Anota recordatorios rápidos aquí. Se guardan en tus Notas.", "Notez ici des rappels rapides. Ils sont enregistrés dans vos Notes.", "Notieren Sie hier schnelle Erinnerungen. Sie werden in Ihren Notizen gespeichert.", "Anote lembretes rápidos aqui. Eles ficam salvos nas suas Notas.", "Isulat dito ang mabibilis na paalala. Nase-save ang mga ito sa iyong Notes."],
];

const pick = (i: number) => Object.fromEntries(ROWS.map((r) => [r[0], r[i]!]));
const area: AreaCatalog = { es: pick(1), fr: pick(2), de: pick(3), pt: pick(4), fil: pick(5) };
export default area;

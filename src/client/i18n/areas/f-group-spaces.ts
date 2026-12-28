import type { AreaCatalog } from ".";

/** Texts added by the December 2026 Zoho-parity features (group tasks, events and notes in Streams). Each row: English (the key), then es, fr, de, pt, fil. */
const ROWS: [string, string, string, string, string, string][] = [
  // Tabs of a group
  ["Group space", "Espacio del grupo", "Espace du groupe", "Gruppenbereich", "Espaço do grupo", "Espasyo ng grupo"],
  ["Posts", "Publicaciones", "Publications", "Beiträge", "Publicações", "Mga post"],
  ["Tasks", "Tareas", "Tâches", "Aufgaben", "Tarefas", "Mga gawain"],
  ["Events", "Eventos", "Événements", "Termine", "Eventos", "Mga event"],
  // Activity entries in the feed
  ["{name} added the task “{title}”", "{name} añadió la tarea «{title}»", "{name} a ajouté la tâche « {title} »", "{name} hat die Aufgabe „{title}“ hinzugefügt", "{name} adicionou a tarefa “{title}”", "Idinagdag ni {name} ang gawaing “{title}”"],
  ["{name} assigned the task “{title}”", "{name} asignó la tarea «{title}»", "{name} a attribué la tâche « {title} »", "{name} hat die Aufgabe „{title}“ zugewiesen", "{name} atribuiu a tarefa “{title}”", "Itinalaga ni {name} ang gawaing “{title}”"],
  ["{name} completed the task “{title}”", "{name} completó la tarea «{title}»", "{name} a terminé la tâche « {title} »", "{name} hat die Aufgabe „{title}“ erledigt", "{name} concluiu a tarefa “{title}”", "Natapos ni {name} ang gawaing “{title}”"],
  ["{name} started the task “{title}”", "{name} empezó la tarea «{title}»", "{name} a commencé la tâche « {title} »", "{name} hat mit der Aufgabe „{title}“ begonnen", "{name} começou a tarefa “{title}”", "Sinimulan ni {name} ang gawaing “{title}”"],
  ["{name} reopened the task “{title}”", "{name} volvió a abrir la tarea «{title}»", "{name} a rouvert la tâche « {title} »", "{name} hat die Aufgabe „{title}“ wieder geöffnet", "{name} reabriu a tarefa “{title}”", "Muling binuksan ni {name} ang gawaing “{title}”"],
  ["{name} deleted the task “{title}”", "{name} eliminó la tarea «{title}»", "{name} a supprimé la tâche « {title} »", "{name} hat die Aufgabe „{title}“ gelöscht", "{name} excluiu a tarefa “{title}”", "Binura ni {name} ang gawaing “{title}”"],
  ["{name} added the event “{title}”", "{name} añadió el evento «{title}»", "{name} a ajouté l'événement « {title} »", "{name} hat den Termin „{title}“ hinzugefügt", "{name} adicionou o evento “{title}”", "Idinagdag ni {name} ang event na “{title}”"],
  ["{name} changed the event “{title}”", "{name} cambió el evento «{title}»", "{name} a modifié l'événement « {title} »", "{name} hat den Termin „{title}“ geändert", "{name} alterou o evento “{title}”", "Binago ni {name} ang event na “{title}”"],
  ["{name} deleted the event “{title}”", "{name} eliminó el evento «{title}»", "{name} a supprimé l'événement « {title} »", "{name} hat den Termin „{title}“ gelöscht", "{name} excluiu o evento “{title}”", "Binura ni {name} ang event na “{title}”"],
  ["{name} added the note “{title}”", "{name} añadió la nota «{title}»", "{name} a ajouté la note « {title} »", "{name} hat die Notiz „{title}“ hinzugefügt", "{name} adicionou a nota “{title}”", "Idinagdag ni {name} ang tala na “{title}”"],
  ["{name} edited the note “{title}”", "{name} editó la nota «{title}»", "{name} a modifié la note « {title} »", "{name} hat die Notiz „{title}“ bearbeitet", "{name} editou a nota “{title}”", "In-edit ni {name} ang tala na “{title}”"],
  ["{name} deleted the note “{title}”", "{name} eliminó la nota «{title}»", "{name} a supprimé la note « {title} »", "{name} hat die Notiz „{title}“ gelöscht", "{name} excluiu a nota “{title}”", "Binura ni {name} ang tala na “{title}”"],
  ["(untitled)", "(sin título)", "(sans titre)", "(ohne Titel)", "(sem título)", "(walang pamagat)"],
  // Tasks
  ["Add a group task", "Añadir una tarea del grupo", "Ajouter une tâche du groupe", "Gruppenaufgabe hinzufügen", "Adicionar uma tarefa do grupo", "Magdagdag ng gawain ng grupo"],
  ["Add a task for the group — press Enter", "Añade una tarea para el grupo y pulsa Intro", "Ajoutez une tâche pour le groupe — appuyez sur Entrée", "Aufgabe für die Gruppe hinzufügen — Eingabetaste drücken", "Adicione uma tarefa para o grupo — pressione Enter", "Magdagdag ng gawain para sa grupo — pindutin ang Enter"],
  ["Comments", "Comentarios", "Commentaires", "Kommentare", "Comentários", "Mga komento"],
  ["Added by {name} · {date}", "Añadida por {name} · {date}", "Ajouté par {name} · {date}", "Hinzugefügt von {name} · {date}", "Adicionada por {name} · {date}", "Idinagdag ni {name} · {date}"],
  ["Delete this group task?", "¿Eliminar esta tarea del grupo?", "Supprimer cette tâche du groupe ?", "Diese Gruppenaufgabe löschen?", "Excluir esta tarefa do grupo?", "Burahin ang gawaing ito ng grupo?"],
  ["Group tasks", "Tareas de grupos", "Tâches de groupe", "Gruppenaufgaben", "Tarefas de grupos", "Mga gawain ng grupo"],
  ["Assigned to you in your Streams groups", "Asignadas a ti en tus grupos de Streams", "Qui vous sont attribuées dans vos groupes Streams", "Ihnen in Ihren Streams-Gruppen zugewiesen", "Atribuídas a você nos seus grupos do Streams", "Itinalaga sa iyo sa iyong mga grupo sa Streams"],
  ["Show done tasks", "Mostrar tareas hechas", "Afficher les tâches terminées", "Erledigte Aufgaben anzeigen", "Mostrar tarefas concluídas", "Ipakita ang mga tapos na gawain"],
  ["No group tasks are assigned to you.", "No tienes tareas de grupo asignadas.", "Aucune tâche de groupe ne vous est attribuée.", "Ihnen sind keine Gruppenaufgaben zugewiesen.", "Nenhuma tarefa de grupo foi atribuída a você.", "Walang gawain ng grupo na nakatalaga sa iyo."],
  // Events
  ["Your answer", "Tu respuesta", "Votre réponse", "Ihre Antwort", "Sua resposta", "Ang sagot mo"],
  ["Event options", "Opciones del evento", "Options de l'événement", "Terminoptionen", "Opções do evento", "Mga opsyon ng event"],
  ["Download .ics", "Descargar .ics", "Télécharger le .ics", ".ics herunterladen", "Baixar .ics", "I-download ang .ics"],
  ["Delete event", "Eliminar evento", "Supprimer l'événement", "Termin löschen", "Excluir evento", "Burahin ang event"],
  ["Delete \"{title}\" for everyone in the group?", "¿Eliminar «{title}» para todos los del grupo?", "Supprimer « {title} » pour tout le groupe ?", "„{title}“ für alle in der Gruppe löschen?", "Excluir “{title}” para todos do grupo?", "Burahin ang “{title}” para sa lahat sa grupo?"],
  ["{going} going · {maybe} maybe · {no} not going", "{going} van · {maybe} quizá · {no} no van", "{going} présents · {maybe} peut-être · {no} absents", "{going} nehmen teil · {maybe} vielleicht · {no} nehmen nicht teil", "{going} vão · {maybe} talvez · {no} não vão", "{going} pupunta · {maybe} baka · {no} hindi pupunta"],
  ["Group events also show in each member's Calendar.", "Los eventos del grupo también aparecen en el Calendario de cada miembro.", "Les événements du groupe apparaissent aussi dans le Calendrier de chaque membre.", "Gruppentermine erscheinen auch im Kalender jedes Mitglieds.", "Os eventos do grupo também aparecem na Agenda de cada membro.", "Lumalabas din ang mga event ng grupo sa Calendar ng bawat miyembro."],
  ["Past events", "Eventos pasados", "Événements passés", "Vergangene Termine", "Eventos passados", "Mga nakaraang event"],
  ["No group events yet.", "Aún no hay eventos del grupo.", "Aucun événement de groupe pour l'instant.", "Noch keine Gruppentermine.", "Ainda não há eventos do grupo.", "Wala pang event ng grupo."],
  ["Starts", "Empieza", "Début", "Beginn", "Começa", "Magsisimula"],
  ["Changes apply to every date of this repeating event.", "Los cambios se aplican a todas las fechas de este evento periódico.", "Les modifications s'appliquent à toutes les dates de cet événement périodique.", "Änderungen gelten für alle Daten dieses Serientermins.", "As alterações valem para todas as datas deste evento recorrente.", "Ilalapat ang mga pagbabago sa bawat petsa ng umuulit na event na ito."],
  ["Every member of the group sees this event and can answer whether they're going.", "Todos los miembros del grupo ven este evento y pueden responder si irán.", "Tous les membres du groupe voient cet événement et peuvent indiquer s'ils viendront.", "Alle Mitglieder der Gruppe sehen diesen Termin und können zu- oder absagen.", "Todos os membros do grupo veem este evento e podem responder se vão.", "Nakikita ng bawat miyembro ng grupo ang event na ito at masasagot nila kung pupunta sila."],
  ["Event of the Streams group {name}", "Evento del grupo de Streams {name}", "Événement du groupe Streams {name}", "Termin der Streams-Gruppe {name}", "Evento do grupo do Streams {name}", "Event ng grupo sa Streams na {name}"],
  ["Events of the Streams group {name}", "Eventos del grupo de Streams {name}", "Événements du groupe Streams {name}", "Termine der Streams-Gruppe {name}", "Eventos do grupo do Streams {name}", "Mga event ng grupo sa Streams na {name}"],
  ["Streams groups", "Grupos de Streams", "Groupes Streams", "Streams-Gruppen", "Grupos do Streams", "Mga grupo sa Streams"],
  // Notes
  ["New group note", "Nueva nota del grupo", "Nouvelle note de groupe", "Neue Gruppennotiz", "Nova nota do grupo", "Bagong tala ng grupo"],
  ["Note title", "Título de la nota", "Titre de la note", "Titel der Notiz", "Título da nota", "Pamagat ng tala"],
  ["Every member of the group can edit these notes.", "Todos los miembros del grupo pueden editar estas notas.", "Tous les membres du groupe peuvent modifier ces notes.", "Alle Mitglieder der Gruppe können diese Notizen bearbeiten.", "Todos os membros do grupo podem editar estas notas.", "Maaaring i-edit ng bawat miyembro ng grupo ang mga talang ito."],
  ["Last edited by {name} · {date}", "Última edición de {name} · {date}", "Dernière modification par {name} · {date}", "Zuletzt bearbeitet von {name} · {date}", "Última edição por {name} · {date}", "Huling in-edit ni {name} · {date}"],
  ["No group notes yet.", "Aún no hay notas del grupo.", "Aucune note de groupe pour l'instant.", "Noch keine Gruppennotizen.", "Ainda não há notas do grupo.", "Wala pang tala ng grupo."],
  ["Delete this note for everyone in the group?", "¿Eliminar esta nota para todos los del grupo?", "Supprimer cette note pour tout le groupe ?", "Diese Notiz für alle in der Gruppe löschen?", "Excluir esta nota para todos do grupo?", "Burahin ang talang ito para sa lahat sa grupo?"],
  // Server messages (apps/group-spaces.ts, streams.ts)
  ["Give the task a title", "Ponle un título a la tarea", "Donnez un titre à la tâche", "Geben Sie der Aufgabe einen Titel", "Dê um título à tarefa", "Bigyan ng pamagat ang gawain"],
  ["Tasks can only be assigned to members of the group", "Las tareas solo se pueden asignar a miembros del grupo", "Les tâches ne peuvent être attribuées qu'aux membres du groupe", "Aufgaben können nur Mitgliedern der Gruppe zugewiesen werden", "As tarefas só podem ser atribuídas a membros do grupo", "Maitatalaga lang ang mga gawain sa mga miyembro ng grupo"],
  ["Only the person who added it or a moderator can delete this", "Solo quien lo añadió o un moderador puede eliminarlo", "Seule la personne qui l'a ajouté ou un modérateur peut le supprimer", "Nur die Person, die es hinzugefügt hat, oder ein Moderator kann es löschen", "Só quem adicionou ou um moderador pode excluir isto", "Ang nagdagdag lang nito o isang moderator ang makakabura nito"],
  ["Only the person who added this event or a moderator can change it", "Solo quien añadió este evento o un moderador puede cambiarlo", "Seule la personne qui a ajouté cet événement ou un modérateur peut le modifier", "Nur die Person, die diesen Termin hinzugefügt hat, oder ein Moderator kann ihn ändern", "Só quem adicionou este evento ou um moderador pode alterá-lo", "Ang nagdagdag lang ng event na ito o isang moderator ang makakapagbago nito"],
  ["Activity entries can't be edited", "Las entradas de actividad no se pueden editar", "Les entrées d'activité ne peuvent pas être modifiées", "Aktivitätseinträge können nicht bearbeitet werden", "Entradas de atividade não podem ser editadas", "Hindi maaaring i-edit ang mga tala ng aktibidad"],
  ["Title is required", "El título es obligatorio", "Le titre est obligatoire", "Ein Titel ist erforderlich", "O título é obrigatório", "Kailangan ang pamagat"],
  ["End must be after start", "El final debe ser posterior al inicio", "La fin doit être après le début", "Das Ende muss nach dem Beginn liegen", "O fim deve ser depois do início", "Dapat nasa huli ng simula ang katapusan"],
  ["Invalid recurrence rule", "Regla de repetición no válida", "Règle de répétition non valide", "Ungültige Wiederholungsregel", "Regra de repetição inválida", "Hindi wastong tuntunin ng pag-ulit"],
  ["Unknown time zone", "Zona horaria desconocida", "Fuseau horaire inconnu", "Unbekannte Zeitzone", "Fuso horário desconhecido", "Hindi kilalang time zone"],
];
const pick = (i: number) => Object.fromEntries(ROWS.map((r) => [r[0], r[i]!]));
const area: AreaCatalog = { es: pick(1), fr: pick(2), de: pick(3), pt: pick(4), fil: pick(5) };
export default area;

import type { AreaCatalog } from ".";

/** Texts added by the ninth December 2026 audit (mail screens). Each row: English (the key), then es, fr, de, pt, fil. */
const ROWS: [string, string, string, string, string, string][] = [
  // Confirms (apps/dialogs.tsx): one message, its own sentence.
  ["Permanently delete the message in Trash?", "¿Eliminar definitivamente el mensaje de la papelera?", "Supprimer définitivement le message de la corbeille ?", "Die Nachricht im Papierkorb endgültig löschen?", "Excluir permanentemente a mensagem da lixeira?", "Permanenteng burahin ang mensahe sa Trash?"],
  ["Permanently delete the message in Spam?", "¿Eliminar definitivamente el mensaje de spam?", "Supprimer définitivement le message du spam ?", "Die Nachricht im Spam endgültig löschen?", "Excluir permanentemente a mensagem do spam?", "Permanenteng burahin ang mensahe sa Spam?"],
  ["Empty Spam", "Vaciar spam", "Vider le spam", "Spam leeren", "Esvaziar spam", "Alisan ng laman ang Spam"],
  // Tag colour (mail/TagColour.tsx).
  ["Enter a colour like #2563eb or #26e", "Escribe un color como #2563eb o #26e", "Saisissez une couleur comme #2563eb ou #26e", "Geben Sie eine Farbe wie #2563eb oder #26e ein", "Digite uma cor como #2563eb ou #26e", "Maglagay ng kulay gaya ng #2563eb o #26e"],
  // Load errors (admin/LoadError.tsx): whole sentences.
  ["Couldn't load this page.", "No se pudo cargar esta página.", "Impossible de charger cette page.", "Diese Seite konnte nicht geladen werden.", "Não foi possível carregar esta página.", "Hindi ma-load ang pahinang ito."],
  ["Couldn't load the dashboard.", "No se pudo cargar el panel.", "Impossible de charger le tableau de bord.", "Die Übersicht konnte nicht geladen werden.", "Não foi possível carregar o painel.", "Hindi ma-load ang dashboard."],
  ["Couldn't load the user list.", "No se pudo cargar la lista de usuarios.", "Impossible de charger la liste des utilisateurs.", "Die Benutzerliste konnte nicht geladen werden.", "Não foi possível carregar a lista de usuários.", "Hindi ma-load ang listahan ng user."],
  ["Couldn't load the reports.", "No se pudieron cargar los informes.", "Impossible de charger les rapports.", "Die Berichte konnten nicht geladen werden.", "Não foi possível carregar os relatórios.", "Hindi ma-load ang mga ulat."],
  ["Couldn't load the domains.", "No se pudieron cargar los dominios.", "Impossible de charger les domaines.", "Die Domains konnten nicht geladen werden.", "Não foi possível carregar os domínios.", "Hindi ma-load ang mga domain."],
  ["Couldn't load the audit log.", "No se pudo cargar el registro de auditoría.", "Impossible de charger le journal d'audit.", "Das Audit-Protokoll konnte nicht geladen werden.", "Não foi possível carregar o log de auditoria.", "Hindi ma-load ang audit log."],
  ["Couldn't load the organization.", "No se pudo cargar la organización.", "Impossible de charger l'organisation.", "Die Organisation konnte nicht geladen werden.", "Não foi possível carregar a organização.", "Hindi ma-load ang organisasyon."],
  ["Couldn't load the logo and announcement.", "No se pudieron cargar el logotipo y el anuncio.", "Impossible de charger le logo et l'annonce.", "Logo und Ankündigung konnten nicht geladen werden.", "Não foi possível carregar o logotipo e o comunicado.", "Hindi ma-load ang logo at anunsyo."],
  ["Couldn't load the backups.", "No se pudieron cargar las copias de seguridad.", "Impossible de charger les sauvegardes.", "Die Sicherungen konnten nicht geladen werden.", "Não foi possível carregar os backups.", "Hindi ma-load ang mga backup."],
  ["Couldn't load the groups.", "No se pudieron cargar los grupos.", "Impossible de charger les groupes.", "Die Gruppen konnten nicht geladen werden.", "Não foi possível carregar os grupos.", "Hindi ma-load ang mga grupo."],
  ["Couldn't load the migrations.", "No se pudieron cargar las migraciones.", "Impossible de charger les migrations.", "Die Migrationen konnten nicht geladen werden.", "Não foi possível carregar as migrações.", "Hindi ma-load ang mga migration."],
  ["Couldn't load the preserved mail.", "No se pudo cargar el correo conservado.", "Impossible de charger le courrier conservé.", "Die aufbewahrten E-Mails konnten nicht geladen werden.", "Não foi possível carregar os e-mails preservados.", "Hindi ma-load ang naka-preserve na mail."],
  ["Couldn't load the mail policies.", "No se pudieron cargar las políticas de correo.", "Impossible de charger les règles de messagerie.", "Die E-Mail-Richtlinien konnten nicht geladen werden.", "Não foi possível carregar as políticas de e-mail.", "Hindi ma-load ang mga mail policy."],
  ["Couldn't load the quarantine.", "No se pudo cargar la cuarentena.", "Impossible de charger la quarantaine.", "Die Quarantäne konnte nicht geladen werden.", "Não foi possível carregar a quarentena.", "Hindi ma-load ang quarantine."],
  ["Couldn't load the journaling settings.", "No se pudo cargar la configuración del registro en diario.", "Impossible de charger les paramètres de journalisation.", "Die Journaling-Einstellungen konnten nicht geladen werden.", "Não foi possível carregar as configurações de registro em diário.", "Hindi ma-load ang mga setting ng journaling."],
  ["Couldn't load the AI help settings.", "No se pudo cargar la configuración de la ayuda de IA.", "Impossible de charger les paramètres de l'aide IA.", "Die Einstellungen der KI-Hilfe konnten nicht geladen werden.", "Não foi possível carregar as configurações da ajuda de IA.", "Hindi ma-load ang mga setting ng tulong ng AI."],
  ["Couldn't load the virus detections.", "No se pudieron cargar las detecciones de virus.", "Impossible de charger les virus détectés.", "Die Virenfunde konnten nicht geladen werden.", "Não foi possível carregar as detecções de vírus.", "Hindi ma-load ang mga na-detect na virus."],
  ["Couldn't load the sign-in activity.", "No se pudo cargar la actividad de inicio de sesión.", "Impossible de charger l'activité de connexion.", "Die Anmeldeaktivität konnte nicht geladen werden.", "Não foi possível carregar a atividade de login.", "Hindi ma-load ang sign-in activity."],
  ["Couldn't load the shared mailboxes.", "No se pudieron cargar los buzones compartidos.", "Impossible de charger les boîtes aux lettres partagées.", "Die freigegebenen Postfächer konnten nicht geladen werden.", "Não foi possível carregar as caixas de correio compartilhadas.", "Hindi ma-load ang mga shared mailbox."],
  ["Couldn't load the signature templates.", "No se pudieron cargar las plantillas de firma.", "Impossible de charger les modèles de signature.", "Die Signaturvorlagen konnten nicht geladen werden.", "Não foi possível carregar os modelos de assinatura.", "Hindi ma-load ang mga signature template."],
  ["Couldn't load the status.", "No se pudo cargar el estado.", "Impossible de charger l'état.", "Der Status konnte nicht geladen werden.", "Não foi possível carregar o status.", "Hindi ma-load ang status."],
  ["Couldn't load the messages.", "No se pudieron cargar los mensajes.", "Impossible de charger les messages.", "Die Nachrichten konnten nicht geladen werden.", "Não foi possível carregar as mensagens.", "Hindi ma-load ang mga mensahe."],
];

const pick = (i: number) => Object.fromEntries(ROWS.map((r) => [r[0], r[i]!]));
const area: AreaCatalog = { es: pick(1), fr: pick(2), de: pick(3), pt: pick(4), fil: pick(5) };
export default area;

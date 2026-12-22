import type { AreaCatalog } from ".";

/** Texts added by sixth December 2026 audit (folders, sticky notes, mail screens). Each row: English (the key), then es, fr, de, pt, fil. */
const ROWS: [string, string, string, string, string, string][] = [
  ["This note was changed somewhere else", "Esta nota se cambió en otro lugar", "Cette note a été modifiée ailleurs", "Diese Notiz wurde an anderer Stelle geändert", "Esta nota foi alterada em outro lugar", "Binago ang tala na ito sa ibang lugar"],
  ["Notify me about new mail in my Inbox and in the folders I turn on in Settings → Folders",
    "Avisarme del correo nuevo en mi bandeja de entrada y en las carpetas que active en Configuración → Carpetas",
    "M'avertir des nouveaux messages dans ma boîte de réception et dans les dossiers que j'active dans Paramètres → Dossiers",
    "Über neue E-Mails in meinem Posteingang und in den Ordnern benachrichtigen, die ich unter Einstellungen → Ordner einschalte",
    "Avisar sobre novos e-mails na minha caixa de entrada e nas pastas que eu ativar em Configurações → Pastas",
    "Abisuhan ako sa bagong mail sa Inbox ko at sa mga folder na ino-on ko sa Settings → Mga folder"],
  ["New mail in this shared mailbox doesn't notify you. Turn it on under Notifications first.",
    "El correo nuevo de este buzón compartido no te notifica. Actívalo primero en Notificaciones.",
    "Les nouveaux messages de cette boîte partagée ne vous notifient pas. Activez-la d'abord dans Notifications.",
    "Neue E-Mails in diesem geteilten Postfach benachrichtigen Sie nicht. Schalten Sie es zuerst unter Benachrichtigungen ein.",
    "Novos e-mails nesta caixa compartilhada não notificam você. Ative-a primeiro em Notificações.",
    "Hindi ka inaabisuhan ng bagong mail sa shared mailbox na ito. I-on muna ito sa Mga notipikasyon."],
  ["New mail in a mailbox you use on someone else's behalf doesn't notify you.",
    "El correo nuevo de un buzón que usas en nombre de otra persona no te notifica.",
    "Les nouveaux messages d'une boîte aux lettres que vous utilisez pour le compte de quelqu'un d'autre ne vous notifient pas.",
    "Neue E-Mails in einem Postfach, das Sie im Auftrag einer anderen Person nutzen, benachrichtigen Sie nicht.",
    "Novos e-mails em uma caixa de correio que você usa em nome de outra pessoa não notificam você.",
    "Hindi ka inaabisuhan ng bagong mail sa mailbox na ginagamit mo para sa ibang tao."],
  ["This sticky note was deleted somewhere else.",
    "Esta nota adhesiva se eliminó en otro lugar.",
    "Cette note adhésive a été supprimée ailleurs.",
    "Diese Haftnotiz wurde an anderer Stelle gelöscht.",
    "Esta nota adesiva foi excluída em outro lugar.",
    "Na-delete sa ibang lugar ang sticky note na ito."],
  ["This sticky note was changed somewhere else, so it now shows the latest version.",
    "Esta nota adhesiva se cambió en otro lugar, así que ahora muestra la versión más reciente.",
    "Cette note adhésive a été modifiée ailleurs : elle affiche maintenant la dernière version.",
    "Diese Haftnotiz wurde an anderer Stelle geändert und zeigt jetzt die neueste Fassung.",
    "Esta nota adesiva foi alterada em outro lugar, então agora mostra a versão mais recente.",
    "Binago sa ibang lugar ang sticky note na ito, kaya ipinapakita na nito ang pinakabagong bersyon."],
];

const pick = (i: number) => Object.fromEntries(ROWS.map((r) => [r[0], r[i]!]));
const area: AreaCatalog = { es: pick(1), fr: pick(2), de: pick(3), pt: pick(4), fil: pick(5) };
export default area;

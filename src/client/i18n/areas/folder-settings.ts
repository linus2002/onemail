import type { AreaCatalog } from ".";

/** Settings → Folders (per-folder notifications and conversation view), and sticky notes placed on the screen. Each row: English (the key), then es, fr, de, pt, fil. */
const ROWS: [string, string, string, string, string, string][] = [
  ["Notifications and conversation view are your own choices for each folder. They don't change anything for other people who use this mailbox.",
    "Las notificaciones y la vista de conversación son elecciones tuyas para cada carpeta. No cambian nada para las demás personas que usan este buzón.",
    "Les notifications et la vue conversation sont vos propres choix pour chaque dossier. Elles ne changent rien pour les autres personnes qui utilisent cette boîte aux lettres.",
    "Benachrichtigungen und Unterhaltungsansicht legen Sie für jeden Ordner selbst fest. Für andere Personen, die dieses Postfach nutzen, ändert sich dadurch nichts.",
    "As notificações e a visualização de conversa são escolhas suas para cada pasta. Elas não mudam nada para as outras pessoas que usam esta caixa de correio.",
    "Ikaw ang pumipili ng notipikasyon at conversation view para sa bawat folder. Wala itong binabago para sa ibang gumagamit ng mailbox na ito."],
  ["Search folders", "Buscar carpetas", "Rechercher des dossiers", "Ordner suchen", "Pesquisar pastas", "Maghanap ng folder"],
  ["New-mail notifications are turned off, so no folder notifies right now.",
    "Las notificaciones de correo nuevo están desactivadas, así que ahora ninguna carpeta notifica.",
    "Les notifications de nouveaux messages sont désactivées : aucun dossier ne notifie pour l'instant.",
    "Benachrichtigungen bei neuer E-Mail sind ausgeschaltet, daher benachrichtigt derzeit kein Ordner.",
    "As notificações de novos e-mails estão desativadas, então nenhuma pasta notifica no momento.",
    "Naka-off ang notipikasyon sa bagong mail, kaya walang folder na nagnonotipika ngayon."],
  ["Notification settings", "Configuración de notificaciones", "Paramètres de notification", "Benachrichtigungseinstellungen", "Configurações de notificação", "Mga setting ng notipikasyon"],
  ["Conversation view is off in Mail view options, so every folder lists single messages.",
    "La vista de conversación está desactivada en Opciones de vista del correo, así que cada carpeta muestra mensajes sueltos.",
    "La vue conversation est désactivée dans les options d'affichage du courrier : chaque dossier affiche des messages séparés.",
    "Die Unterhaltungsansicht ist in den Mail-Ansichtsoptionen ausgeschaltet, daher zeigt jeder Ordner einzelne Nachrichten.",
    "A visualização de conversa está desativada nas Opções de visualização de e-mail, então cada pasta lista mensagens individuais.",
    "Naka-off ang conversation view sa Mga opsyon sa pagtingin ng mail, kaya isa-isang mensahe ang ipinapakita ng bawat folder."],
  ["Couldn't load folder sizes.", "No se pudieron cargar los tamaños de las carpetas.", "Impossible de charger la taille des dossiers.", "Die Ordnergrößen konnten nicht geladen werden.", "Não foi possível carregar o tamanho das pastas.", "Hindi ma-load ang laki ng mga folder."],
  ["Total", "Total", "Total", "Gesamt", "Total", "Kabuuan"],
  ["No folders match “{query}”.", "Ninguna carpeta coincide con «{query}».", "Aucun dossier ne correspond à « {query} ».", "Kein Ordner passt zu „{query}“.", "Nenhuma pasta corresponde a “{query}”.", "Walang folder na tumutugma sa “{query}”."],
  ["Open {folder}", "Abrir {folder}", "Ouvrir {folder}", "{folder} öffnen", "Abrir {folder}", "Buksan ang {folder}"],
  ["Notifications on for {folder}", "Notificaciones activadas para {folder}", "Notifications activées pour {folder}", "Benachrichtigungen für {folder} an", "Notificações ativadas para {folder}", "Naka-on ang notipikasyon para sa {folder}"],
  ["Notifications off for {folder}", "Notificaciones desactivadas para {folder}", "Notifications désactivées pour {folder}", "Benachrichtigungen für {folder} aus", "Notificações desativadas para {folder}", "Naka-off ang notipikasyon para sa {folder}"],
  ["New mail here notifies you. Click to turn off.", "El correo nuevo aquí te notifica. Haz clic para desactivarlo.", "Les nouveaux messages ici vous notifient. Cliquez pour désactiver.", "Neue E-Mails hier benachrichtigen Sie. Zum Ausschalten klicken.", "Novos e-mails aqui notificam você. Clique para desativar.", "Inaabisuhan ka ng bagong mail dito. I-click para i-off."],
  ["New mail here doesn't notify you. Click to turn on.", "El correo nuevo aquí no te notifica. Haz clic para activarlo.", "Les nouveaux messages ici ne vous notifient pas. Cliquez pour activer.", "Neue E-Mails hier benachrichtigen Sie nicht. Zum Einschalten klicken.", "Novos e-mails aqui não notificam você. Clique para ativar.", "Hindi ka inaabisuhan ng bagong mail dito. I-click para i-on."],
  ["Mail in this folder never notifies.", "El correo de esta carpeta nunca notifica.", "Les messages de ce dossier ne notifient jamais.", "E-Mails in diesem Ordner benachrichtigen nie.", "E-mails nesta pasta nunca notificam.", "Hindi kailanman nagnonotipika ang mail sa folder na ito."],
  ["Conversation view in {folder}", "Vista de conversación en {folder}", "Vue conversation dans {folder}", "Unterhaltungsansicht in {folder}", "Visualização de conversa em {folder}", "Conversation view sa {folder}"],
  ["Folder created", "Carpeta creada", "Dossier créé", "Ordner erstellt", "Pasta criada", "Nagawa ang folder"],
  ["Manage folders", "Administrar carpetas", "Gérer les dossiers", "Ordner verwalten", "Gerenciar pastas", "Pamahalaan ang mga folder"],
  // Sticky notes placed on the screen
  ["All your sticky notes are on the screen. Drag one here to put it back.", "Todas tus notas adhesivas están en la pantalla. Arrastra una aquí para devolverla.", "Toutes vos notes adhésives sont à l'écran. Faites-en glisser une ici pour la ranger.", "Alle Ihre Haftnotizen sind auf dem Bildschirm. Ziehen Sie eine hierher, um sie zurückzulegen.", "Todas as suas notas adesivas estão na tela. Arraste uma para cá para guardá-la.", "Nasa screen ang lahat ng sticky note mo. I-drag ang isa rito para ibalik."],
  ["Drag a note by its handle to keep it anywhere on the screen.", "Arrastra una nota por su asa para dejarla en cualquier lugar de la pantalla.", "Faites glisser une note par sa poignée pour la placer n'importe où à l'écran.", "Ziehen Sie eine Notiz an ihrem Griff, um sie irgendwo auf dem Bildschirm abzulegen.", "Arraste uma nota pela alça para deixá-la em qualquer lugar da tela.", "I-drag ang note sa hawakan nito para ilagay kahit saan sa screen."],
  ["Drag to move. Arrow keys move it too.", "Arrastra para moverla. También puedes usar las flechas.", "Faites glisser pour la déplacer. Les flèches la déplacent aussi.", "Zum Verschieben ziehen. Die Pfeiltasten verschieben sie ebenfalls.", "Arraste para mover. As setas também a movem.", "I-drag para ilipat. Gumagana rin ang mga arrow key."],
  ["Drag onto the screen to keep it there. Enter places it.", "Arrástrala a la pantalla para dejarla ahí. Intro la coloca.", "Faites-la glisser sur l'écran pour l'y laisser. Entrée la place.", "Auf den Bildschirm ziehen, um sie dort abzulegen. Eingabe legt sie ab.", "Arraste para a tela para deixá-la lá. Enter a posiciona.", "I-drag sa screen para doon ito manatili. Enter para ilagay."],
  ["Move note (arrow keys)", "Mover nota (flechas)", "Déplacer la note (flèches)", "Notiz verschieben (Pfeiltasten)", "Mover nota (setas)", "Ilipat ang note (mga arrow key)"],
  ["Place note on the screen", "Colocar la nota en la pantalla", "Placer la note à l'écran", "Notiz auf dem Bildschirm ablegen", "Colocar a nota na tela", "Ilagay ang note sa screen"],
  ["Back to the panel", "Volver al panel", "Retour dans le panneau", "Zurück in den Bereich", "Voltar ao painel", "Ibalik sa panel"],
];

const pick = (i: number) => Object.fromEntries(ROWS.map((r) => [r[0], r[i]!]));
const area: AreaCatalog = { es: pick(1), fr: pick(2), de: pick(3), pt: pick(4), fil: pick(5) };
export default area;

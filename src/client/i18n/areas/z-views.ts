import type { AreaCatalog } from ".";

/** Texts added by Zoho-parity features: Newsletters and Notifications views, attachments browser. Each row: English (the key), then es, fr, de, pt, fil. */
const ROWS: [string, string, string, string, string, string][] = [
  ["Newsletters", "Boletines", "Newsletters", "Newsletter", "Newsletters", "Mga newsletter"],
  ["All files", "Todos los archivos", "Tous les fichiers", "Alle Dateien", "Todos os arquivos", "Lahat ng file"],
  ["Images", "Imágenes", "Images", "Bilder", "Imagens", "Mga larawan"],
  ["Documents", "Documentos", "Documents", "Dokumente", "Documentos", "Mga dokumento"],
  ["PDFs", "PDF", "PDF", "PDFs", "PDFs", "Mga PDF"],
  ["Spreadsheets", "Hojas de cálculo", "Feuilles de calcul", "Tabellen", "Planilhas", "Mga spreadsheet"],
  ["Presentations", "Presentaciones", "Présentations", "Präsentationen", "Apresentações", "Mga presentasyon"],
  ["Archives", "Archivos comprimidos", "Archives", "Archive", "Arquivos compactados", "Mga archive"],
  ["Other", "Otros", "Autres", "Sonstige", "Outros", "Iba pa"],
  ["Name (A to Z)", "Nombre (A a Z)", "Nom (A à Z)", "Name (A bis Z)", "Nome (A a Z)", "Pangalan (A hanggang Z)"],
  ["Name (Z to A)", "Nombre (Z a A)", "Nom (Z à A)", "Name (Z bis A)", "Nome (Z a A)", "Pangalan (Z hanggang A)"],
  ["(unknown sender)", "(remitente desconocido)", "(expéditeur inconnu)", "(unbekannter Absender)", "(remetente desconhecido)", "(hindi kilalang nagpadala)"],
  ["Open message", "Abrir mensaje", "Ouvrir le message", "Nachricht öffnen", "Abrir mensagem", "Buksan ang mensahe"],
  ["Grid", "Cuadrícula", "Grille", "Raster", "Grade", "Grid"],
  ["Type of file", "Tipo de archivo", "Type de fichier", "Dateityp", "Tipo de arquivo", "Uri ng file"],
  ["Loading attachments…", "Cargando archivos adjuntos…", "Chargement des pièces jointes…", "Anhänge werden geladen…", "Carregando anexos…", "Nilo-load ang mga attachment…"],
  ["No attachments match.", "Ningún archivo adjunto coincide.", "Aucune pièce jointe ne correspond.", "Keine Anhänge gefunden.", "Nenhum anexo corresponde.", "Walang tugmang attachment."],
  ["No attachments in this mailbox.", "No hay archivos adjuntos en este buzón.", "Aucune pièce jointe dans cette boîte aux lettres.", "In diesem Postfach gibt es keine Anhänge.", "Não há anexos nesta caixa de correio.", "Walang attachment sa mailbox na ito."],
  ["Open the message with {name}", "Abrir el mensaje con {name}", "Ouvrir le message contenant {name}", "Nachricht mit {name} öffnen", "Abrir a mensagem com {name}", "Buksan ang mensaheng may {name}"],
  ["Actions", "Acciones", "Actions", "Aktionen", "Ações", "Mga aksyon"],
  ["Show as a table", "Mostrar como tabla", "Afficher sous forme de tableau", "Als Tabelle anzeigen", "Mostrar como tabela", "Ipakita bilang table"],
  ["Show as text", "Mostrar como texto", "Afficher en texte", "Als Text anzeigen", "Mostrar como texto", "Ipakita bilang text"],
  ["Table", "Tabla", "Tableau", "Tabelle", "Tabela", "Table"],
  ["{rows} rows · {cols} columns", "{rows} filas · {cols} columnas", "{rows} lignes · {cols} colonnes", "{rows} Zeilen · {cols} Spalten", "{rows} linhas · {cols} colunas", "{rows} row · {cols} column"],
  ["Showing the first {n} rows. Download the file to see all of them.", "Se muestran las primeras {n} filas. Descarga el archivo para verlas todas.", "Affichage des {n} premières lignes. Téléchargez le fichier pour toutes les voir.", "Die ersten {n} Zeilen werden angezeigt. Laden Sie die Datei herunter, um alle zu sehen.", "Mostrando as primeiras {n} linhas. Baixe o arquivo para ver todas.", "Ipinapakita ang unang {n} row. I-download ang file para makita ang lahat."],
  ["Browse attachment files", "Explorar archivos adjuntos", "Parcourir les pièces jointes", "Anhänge durchsuchen", "Navegar pelos anexos", "I-browse ang mga attachment"],
  ["Not a newsletter", "No es un boletín", "Ce n'est pas une newsletter", "Kein Newsletter", "Não é uma newsletter", "Hindi newsletter"],
  ["Not a notification", "No es una notificación", "Ce n'est pas une notification", "Keine Benachrichtigung", "Não é uma notificação", "Hindi notification"],
  ["Mail from {address} won't be sorted into Newsletters", "El correo de {address} no se clasificará en Boletines", "Les messages de {address} ne seront plus classés dans Newsletters", "E-Mails von {address} werden nicht mehr unter Newsletter einsortiert", "Os e-mails de {address} não serão classificados em Newsletters", "Hindi na ilalagay sa Mga newsletter ang mail mula sa {address}"],
  ["Mail from {address} won't be sorted into Notifications", "El correo de {address} no se clasificará en Notificaciones", "Les messages de {address} ne seront plus classés dans Notifications", "E-Mails von {address} werden nicht mehr unter Benachrichtigungen einsortiert", "Os e-mails de {address} não serão classificados em Notificações", "Hindi na ilalagay sa Mga Notification ang mail mula sa {address}"],
  ["Smart views", "Vistas inteligentes", "Vues intelligentes", "Intelligente Ansichten", "Visualizações inteligentes", "Mga smart view"],
  ["Newsletters and Notifications collect bulk mail and automatic messages as they arrive. The mail stays in its folder; these views only gather it.", "Boletines y Notificaciones reúnen el correo masivo y los mensajes automáticos a medida que llegan. El correo sigue en su carpeta; estas vistas solo lo agrupan.", "Newsletters et Notifications regroupent les envois en masse et les messages automatiques dès leur arrivée. Les messages restent dans leur dossier ; ces vues ne font que les rassembler.", "Newsletter und Benachrichtigungen sammeln Massen-E-Mails und automatische Nachrichten beim Eingang. Die E-Mails bleiben in ihrem Ordner; diese Ansichten fassen sie nur zusammen.", "Newsletters e Notificações reúnem e-mails em massa e mensagens automáticas à medida que chegam. O e-mail continua na sua pasta; estas visualizações apenas o agrupam.", "Tinitipon ng Mga newsletter at Mga Notification ang bulk mail at mga awtomatikong mensahe pagdating nito. Nananatili ang mail sa folder nito; tinitipon lang ito ng mga view na ito."],
  ["Show Newsletters in the folder pane", "Mostrar Boletines en el panel de carpetas", "Afficher Newsletters dans le volet des dossiers", "Newsletter im Ordnerbereich anzeigen", "Mostrar Newsletters no painel de pastas", "Ipakita ang Mga newsletter sa folder pane"],
  ["Show Notifications in the folder pane", "Mostrar Notificaciones en el panel de carpetas", "Afficher Notifications dans le volet des dossiers", "Benachrichtigungen im Ordnerbereich anzeigen", "Mostrar Notificações no painel de pastas", "Ipakita ang Mga Notification sa folder pane"],
  ["Senders kept out of these views", "Remitentes excluidos de estas vistas", "Expéditeurs exclus de ces vues", "Von diesen Ansichten ausgenommene Absender", "Remetentes excluídos destas visualizações", "Mga nagpadalang hindi isinasama sa mga view na ito"],
  ["None yet. Use “Not a newsletter” or “Not a notification” in a message's More menu.", "Ninguno todavía. Use «No es un boletín» o «No es una notificación» en el menú Más de un mensaje.", "Aucun pour l'instant. Utilisez « Ce n'est pas une newsletter » ou « Ce n'est pas une notification » dans le menu Plus d'un message.", "Noch keine. Verwenden Sie „Kein Newsletter“ oder „Keine Benachrichtigung“ im Menü „Mehr“ einer Nachricht.", "Nenhum ainda. Use “Não é uma newsletter” ou “Não é uma notificação” no menu Mais de uma mensagem.", "Wala pa. Gamitin ang “Hindi newsletter” o “Hindi notification” sa More menu ng isang mensahe."],
  ["Sort mail from {address} again", "Volver a clasificar el correo de {address}", "Classer à nouveau les messages de {address}", "E-Mails von {address} wieder einsortieren", "Voltar a classificar os e-mails de {address}", "Muling ayusin ang mail mula sa {address}"],
  ["Show messages with attachments", "Mostrar mensajes con archivos adjuntos", "Afficher les messages avec pièces jointes", "Nachrichten mit Anhängen anzeigen", "Mostrar mensagens com anexos", "Ipakita ang mga mensaheng may attachment"],
  ["Search by file name or sender", "Buscar por nombre de archivo o remitente", "Rechercher par nom de fichier ou expéditeur", "Nach Dateiname oder Absender suchen", "Pesquisar por nome de arquivo ou remetente", "Maghanap ayon sa pangalan ng file o nagpadala"],
];

const pick = (i: number) => Object.fromEntries(ROWS.map((r) => [r[0], r[i]!]));
const area: AreaCatalog = { es: pick(1), fr: pick(2), de: pick(3), pt: pick(4), fil: pick(5) };
export default area;

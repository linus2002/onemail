import type { AreaCatalog } from ".";

/** Texts of the newer features. Each row: English (the key), then es, fr, de, pt, fil. */
const ROWS: [string, string, string, string, string, string][] = [
  // Automatic setup for mail apps
  ["Set up automatically", "Configuración automática", "Configuration automatique", "Automatisch einrichten", "Configuração automática", "Awtomatikong pag-set up"],
  ["Outlook, Thunderbird and most mail apps find these settings by themselves: add an account with your email address and password. On iPhone, iPad and Mac, install this profile to add mail, calendars and contacts at once.",
    "Outlook, Thunderbird y la mayoría de las apps de correo encuentran estos ajustes solas: añade una cuenta con tu correo y contraseña. En iPhone, iPad y Mac, instala este perfil para añadir correo, calendarios y contactos de una vez.",
    "Outlook, Thunderbird et la plupart des applications de messagerie trouvent ces paramètres seules : ajoutez un compte avec votre adresse e-mail et votre mot de passe. Sur iPhone, iPad et Mac, installez ce profil pour ajouter en une fois le courrier, les agendas et les contacts.",
    "Outlook, Thunderbird und die meisten Mail-Apps finden diese Einstellungen selbst: Fügen Sie ein Konto mit Ihrer E-Mail-Adresse und Ihrem Passwort hinzu. Auf iPhone, iPad und Mac installieren Sie dieses Profil, um E-Mail, Kalender und Kontakte auf einmal hinzuzufügen.",
    "Outlook, Thunderbird e a maioria dos apps de e-mail encontram estas configurações sozinhos: adicione uma conta com seu e-mail e senha. No iPhone, iPad e Mac, instale este perfil para adicionar e-mail, agendas e contatos de uma vez.",
    "Kusang nahahanap ng Outlook, Thunderbird at karamihan ng mail app ang mga setting na ito: magdagdag ng account gamit ang iyong email address at password. Sa iPhone, iPad at Mac, i-install ang profile na ito para maidagdag nang sabay ang mail, kalendaryo at mga contact."],
  ["Download profile for iPhone, iPad and Mac", "Descargar perfil para iPhone, iPad y Mac", "Télécharger le profil pour iPhone, iPad et Mac", "Profil für iPhone, iPad und Mac herunterladen", "Baixar perfil para iPhone, iPad e Mac", "I-download ang profile para sa iPhone, iPad at Mac"],
  ["Optional", "Opcional", "Facultatif", "Optional", "Opcional", "Opsyonal"],
  // Learned spam filter
  ["Learned filter", "Filtro aprendido", "Filtre par apprentissage", "Lernender Filter", "Filtro aprendido", "Natutong filter"],
  ["Learns from people marking mail as spam or not spam, and adds its estimate to each new message's score. It starts once it has learned from {n} of each.",
    "Aprende cuando las personas marcan correo como spam o no spam, y suma su estimación a la puntuación de cada mensaje nuevo. Empieza cuando ha aprendido de {n} de cada tipo.",
    "Apprend lorsque les utilisateurs signalent un message comme spam ou non, et ajoute son estimation au score de chaque nouveau message. Il s'active après avoir appris de {n} messages de chaque type.",
    "Lernt, wenn Personen E-Mails als Spam oder kein Spam markieren, und rechnet seine Einschätzung in die Bewertung jeder neuen Nachricht ein. Er startet, sobald er aus je {n} Nachrichten gelernt hat.",
    "Aprende quando as pessoas marcam e-mails como spam ou não spam e soma sua estimativa à pontuação de cada nova mensagem. Começa depois de aprender com {n} de cada tipo.",
    "Natututo kapag minamarkahan ng mga tao ang mail bilang spam o hindi spam, at idinadagdag ang tantiya nito sa score ng bawat bagong mensahe. Magsisimula ito kapag natuto na mula sa {n} ng bawat uri."],
  ["Learned from {spam} spam and {ham} wanted messages.", "Ha aprendido de {spam} mensajes de spam y {ham} deseados.", "A appris de {spam} spams et de {ham} messages légitimes.", "Gelernt aus {spam} Spam- und {ham} erwünschten Nachrichten.", "Aprendeu com {spam} mensagens de spam e {ham} desejadas.", "Natuto mula sa {spam} spam at {ham} gustong mensahe."],
  ["Active", "Activo", "Actif", "Aktiv", "Ativo", "Aktibo"],
  ["Still learning", "Aún aprendiendo", "En apprentissage", "Lernt noch", "Ainda aprendendo", "Natututo pa"],
  ["Forget everything the filter learned? It starts learning again from new choices.", "¿Olvidar todo lo que aprendió el filtro? Volverá a aprender de nuevas decisiones.", "Oublier tout ce que le filtre a appris ? Il recommencera à apprendre à partir des nouveaux choix.", "Alles vergessen, was der Filter gelernt hat? Er lernt dann aus neuen Entscheidungen von vorn.", "Esquecer tudo o que o filtro aprendeu? Ele volta a aprender com novas escolhas.", "Kalimutan ang lahat ng natutunan ng filter? Muli itong matututo mula sa mga bagong pagpili."],
  ["Start over", "Empezar de nuevo", "Recommencer", "Neu beginnen", "Recomeçar", "Magsimulang muli"],
  // Safe links
  ["Check links in received mail when they're clicked, and warn about spam and phishing sites (safe links)",
    "Comprobar los enlaces del correo recibido al hacer clic y avisar de sitios de spam y phishing (enlaces seguros)",
    "Vérifier les liens des messages reçus au moment du clic et avertir des sites de spam et d'hameçonnage (liens sécurisés)",
    "Links in empfangenen E-Mails beim Anklicken prüfen und vor Spam- und Phishing-Seiten warnen (sichere Links)",
    "Verificar os links dos e-mails recebidos ao clicar e avisar sobre sites de spam e phishing (links seguros)",
    "Suriin ang mga link sa natanggap na mail kapag kini-click, at magbabala tungkol sa mga spam at phishing site (safe links)"],
  ["Let people open a link anyway after the warning", "Permitir abrir el enlace de todos modos tras el aviso", "Autoriser l'ouverture du lien malgré l'avertissement", "Öffnen des Links nach der Warnung trotzdem erlauben", "Permitir abrir o link mesmo após o aviso", "Payagang buksan pa rin ang link pagkatapos ng babala"],
  ["The filter starts over","El filtro empieza de nuevo", "Le filtre recommence", "Der Filter beginnt neu", "O filtro recomeçou", "Nagsimulang muli ang filter"],
];

const pick = (i: number) => Object.fromEntries(ROWS.map((r) => [r[0], r[i]!]));
const area: AreaCatalog = { es: pick(1), fr: pick(2), de: pick(3), pt: pick(4), fil: pick(5) };
export default area;

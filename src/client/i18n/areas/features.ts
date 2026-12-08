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
  // Rooms and equipment
  ["Rooms and equipment", "Salas y equipos", "Salles et équipements", "Räume und Ausstattung", "Salas e equipamentos", "Mga kuwarto at kagamitan"],
  ["Meeting rooms and shared equipment people book with their events. A room can't be booked twice for the same time: the event editor shows when it's free.",
    "Salas de reuniones y equipos compartidos que las personas reservan con sus eventos. Una sala no se puede reservar dos veces a la misma hora: el editor de eventos muestra cuándo está libre.",
    "Salles de réunion et équipements partagés que chacun réserve avec ses événements. Une salle ne peut pas être réservée deux fois au même moment : l'éditeur d'événement indique quand elle est libre.",
    "Besprechungsräume und gemeinsame Ausstattung, die mit Terminen gebucht werden. Ein Raum kann nicht zweimal zur selben Zeit gebucht werden: Der Termineditor zeigt, wann er frei ist.",
    "Salas de reunião e equipamentos compartilhados que as pessoas reservam com seus eventos. Uma sala não pode ser reservada duas vezes no mesmo horário: o editor de eventos mostra quando está livre.",
    "Mga meeting room at pinagsasaluhang kagamitan na bina-book kasama ng mga event. Hindi mabu-book nang dalawang beses ang isang kuwarto sa parehong oras: ipinapakita ng event editor kung kailan ito bakante."],
  ["Add room or equipment", "Añadir sala o equipo", "Ajouter une salle ou un équipement", "Raum oder Ausstattung hinzufügen", "Adicionar sala ou equipamento", "Magdagdag ng kuwarto o kagamitan"],
  ["Nothing yet. Add your meeting rooms, projectors, cars and other things people book.", "Aún no hay nada. Añade tus salas de reuniones, proyectores, coches y otras cosas que se reservan.", "Rien pour l'instant. Ajoutez vos salles de réunion, projecteurs, véhicules et autres ressources à réserver.", "Noch nichts. Fügen Sie Besprechungsräume, Projektoren, Fahrzeuge und andere buchbare Dinge hinzu.", "Nada ainda. Adicione suas salas de reunião, projetores, carros e outras coisas que as pessoas reservam.", "Wala pa. Idagdag ang inyong mga meeting room, projector, sasakyan at iba pang bina-book."],
  ["Capacity", "Capacidad", "Capacité", "Kapazität", "Capacidade", "Kapasidad"],
  ["Room", "Sala", "Salle", "Raum", "Sala", "Kuwarto"],
  ["Equipment", "Equipo", "Équipement", "Ausstattung", "Equipamento", "Kagamitan"],
  ["Remove {name}? It can't be booked any more; events that already have it keep it.", "¿Quitar {name}? Ya no se podrá reservar; los eventos que ya la tienen la conservan.", "Retirer {name} ? Elle ne pourra plus être réservée ; les événements qui l'ont déjà la conservent.", "{name} entfernen? Es kann nicht mehr gebucht werden; Termine, die es schon haben, behalten es.", "Remover {name}? Não poderá mais ser reservado; eventos que já o têm continuam com ele.", "Alisin ang {name}? Hindi na ito mabu-book; mananatili ito sa mga event na mayroon na nito."],
  ["Edit {name}", "Editar {name}", "Modifier {name}", "{name} bearbeiten", "Editar {name}", "I-edit ang {name}"],
  ["For example: Boardroom, Projector 2", "Por ejemplo: Sala de juntas, Proyector 2", "Par exemple : Salle du conseil, Projecteur 2", "Zum Beispiel: Konferenzraum, Projektor 2", "Por exemplo: Sala de diretoria, Projetor 2", "Halimbawa: Boardroom, Projector 2"],
  ["Capacity (people)", "Capacidad (personas)", "Capacité (personnes)", "Kapazität (Personen)", "Capacidade (pessoas)", "Kapasidad (tao)"],
  ["For example: 3rd floor, east wing", "Por ejemplo: 3.ª planta, ala este", "Par exemple : 3e étage, aile est", "Zum Beispiel: 3. Stock, Ostflügel", "Por exemplo: 3º andar, ala leste", "Halimbawa: ika-3 palapag, east wing"],
  ["{n} people", "{n} personas", "{n} personnes", "{n} Personen", "{n} pessoas", "{n} tao"],
  ["Booked at this time", "Reservado a esta hora", "Réservé à cette heure", "Zu dieser Zeit gebucht", "Reservado neste horário", "Naka-book sa oras na ito"],
  ["Free", "Libre", "Libre", "Frei", "Livre", "Bakante"],
];

const pick =(i: number) => Object.fromEntries(ROWS.map((r) => [r[0], r[i]!]));
const area: AreaCatalog = { es: pick(1), fr: pick(2), de: pick(3), pt: pick(4), fil: pick(5) };
export default area;

import type { AreaCatalog } from ".";

/** Texts added by Zoho-parity features: quick reply, emoji picker, contact card. Each row: English (the key), then es, fr, de, pt, fil. */
const ROWS: [string, string, string, string, string, string][] = [
  ["Translate", "Traducir", "Traduire", "Übersetzen", "Traduzir", "Isalin"],
  ["Translating…", "Traduciendo…", "Traduction…", "Wird übersetzt…", "Traduzindo…", "Isinasalin…"],
  ["Translation", "Traducción", "Traduction", "Übersetzung", "Tradução", "Salin"],
  ["Translate into", "Traducir al", "Traduire en", "Übersetzen in", "Traduzir para", "Isalin sa"],
  ["Sends this message to your organization's AI service", "Envía este mensaje al servicio de IA de tu organización", "Envoie ce message au service d'IA de votre organisation", "Sendet diese Nachricht an den KI-Dienst Ihrer Organisation", "Envia esta mensagem ao serviço de IA da sua organização", "Ipinapadala ang mensaheng ito sa AI service ng iyong organisasyon"],
  ["This language isn't available for translation", "Este idioma no está disponible para traducir", "Cette langue n'est pas disponible pour la traduction", "Diese Sprache ist für die Übersetzung nicht verfügbar", "Este idioma não está disponível para tradução", "Hindi available ang wikang ito para sa pagsasalin"],
  // Quick reply
  ["Reply to {name}…", "Responder a {name}…", "Répondre à {name}…", "{name} antworten…", "Responder a {name}…", "Sumagot kay {name}…"],
  ["Quick reply", "Respuesta rápida", "Réponse rapide", "Schnellantwort", "Resposta rápida", "Mabilis na sagot"],
  ["Write your reply…", "Escribe tu respuesta…", "Écrivez votre réponse…", "Schreiben Sie Ihre Antwort…", "Escreva a sua resposta…", "Isulat ang iyong sagot…"],
  ["Open full editor", "Abrir editor completo", "Ouvrir l’éditeur complet", "Vollständigen Editor öffnen", "Abrir editor completo", "Buksan ang buong editor"],
  ["Discard this reply?", "¿Descartar esta respuesta?", "Abandonner cette réponse ?", "Diese Antwort verwerfen?", "Descartar esta resposta?", "Itapon ang sagot na ito?"],
  ["The reply is still being prepared. Try again in a moment.", "La respuesta aún se está preparando. Inténtalo de nuevo en un momento.", "La réponse est encore en préparation. Réessayez dans un instant.", "Die Antwort wird noch vorbereitet. Versuchen Sie es gleich noch einmal.", "A resposta ainda está a ser preparada. Tente novamente daqui a pouco.", "Inihahanda pa ang sagot. Subukang muli maya-maya."],
  // Contact card
  ["Contact card for {name}", "Tarjeta de contacto de {name}", "Fiche contact de {name}", "Kontaktkarte von {name}", "Cartão de contacto de {name}", "Contact card ni {name}"],
  ["Add to contacts", "Añadir a contactos", "Ajouter aux contacts", "Zu Kontakten hinzufügen", "Adicionar aos contactos", "Idagdag sa mga contact"],
  ["Search mail from this person", "Buscar correos de esta persona", "Rechercher les e-mails de cette personne", "E-Mails dieser Person suchen", "Pesquisar e-mails desta pessoa", "Hanapin ang mga mail mula sa taong ito"],
  ["Block sender", "Bloquear remitente", "Bloquer l’expéditeur", "Absender blockieren", "Bloquear remetente", "I-block ang nagpadala"],
  ["Block", "Bloquear", "Bloquer", "Blockieren", "Bloquear", "I-block"],
  ["Block {address}? New mail from this address will go to Spam.", "¿Bloquear {address}? El correo nuevo de esta dirección irá a Spam.", "Bloquer {address} ? Les nouveaux e-mails de cette adresse iront dans Spam.", "{address} blockieren? Neue E-Mails von dieser Adresse landen im Spam.", "Bloquear {address}? Os novos e-mails deste endereço irão para Spam.", "I-block ang {address}? Mapupunta sa Spam ang bagong mail mula sa address na ito."],
  ["{address} is blocked. Change this in Settings → Anti-spam.", "{address} está bloqueado. Cámbialo en Configuración → Antispam.", "{address} est bloqué. Modifiez cela dans Paramètres → Anti-spam.", "{address} ist blockiert. Ändern Sie dies unter Einstellungen → Anti-Spam.", "{address} está bloqueado. Altere isto em Definições → Anti-spam.", "Naka-block ang {address}. Baguhin ito sa Settings → Anti-spam."],
  ["Couldn't copy the address", "No se pudo copiar la dirección", "Impossible de copier l’adresse", "Die Adresse konnte nicht kopiert werden", "Não foi possível copiar o endereço", "Hindi makopya ang address"],
  // Emoji picker
  ["Recently used", "Usados recientemente", "Utilisés récemment", "Zuletzt verwendet", "Usados recentemente", "Kamakailang ginamit"],
  ["Smileys", "Caras", "Smileys", "Smileys", "Carinhas", "Mga smiley"],
  ["Nature", "Naturaleza", "Nature", "Natur", "Natureza", "Kalikasan"],
  ["Food", "Comida", "Nourriture", "Essen", "Comida", "Pagkain"],
  ["Activities", "Actividades", "Activités", "Aktivitäten", "Atividades", "Mga aktibidad"],
  ["Travel", "Viajes", "Voyages", "Reisen", "Viagens", "Paglalakbay"],
  ["Objects", "Objetos", "Objets", "Objekte", "Objetos", "Mga bagay"],
  ["Symbols", "Símbolos", "Symboles", "Symbole", "Símbolos", "Mga simbolo"],
  ["Emoji", "Emoji", "Émoji", "Emoji", "Emoji", "Emoji"],
  ["Search emoji", "Buscar emoji", "Rechercher un émoji", "Emoji suchen", "Pesquisar emoji", "Maghanap ng emoji"],
  ["Insert emoji", "Insertar emoji", "Insérer un émoji", "Emoji einfügen", "Inserir emoji", "Maglagay ng emoji"],
  ["No emoji found", "No se encontraron emojis", "Aucun émoji trouvé", "Keine Emojis gefunden", "Nenhum emoji encontrado", "Walang nahanap na emoji"],
];

const pick = (i: number) => Object.fromEntries(ROWS.map((r) => [r[0], r[i]!]));
const area: AreaCatalog = { es: pick(1), fr: pick(2), de: pick(3), pt: pick(4), fil: pick(5) };
export default area;

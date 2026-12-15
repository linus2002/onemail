import type { AreaCatalog } from ".";

/** Texts added by the fifth December 2026 audit. Each row: English (the key), then es, fr, de, pt, fil. */
const ROWS: [string, string, string, string, string, string][] = [
  ["The link couldn't be checked. Check your connection and try again.", "No se pudo comprobar el enlace. Revisa tu conexión e inténtalo de nuevo.", "Impossible de vérifier le lien. Vérifiez votre connexion et réessayez.", "Der Link konnte nicht geprüft werden. Prüfen Sie Ihre Verbindung und versuchen Sie es erneut.", "Não foi possível verificar o link. Verifique sua conexão e tente novamente.", "Hindi masuri ang link. Tingnan ang iyong koneksyon at subukang muli."],
  ["Remove this contact's photo?", "¿Quitar la foto de este contacto?", "Supprimer la photo de ce contact ?", "Foto dieses Kontakts entfernen?", "Remover a foto deste contato?", "Alisin ang larawan ng contact na ito?"],
  ["Merge {n} contacts into “{name}”? Their emails, phones and groups are added to it, and the others move to Trash, where you can restore them for 30 days.", "¿Combinar {n} contactos en “{name}”? Sus correos, teléfonos y grupos se le añaden, y los demás pasan a la Papelera, donde puedes restaurarlos durante 30 días.", "Fusionner {n} contacts dans « {name} » ? Leurs e-mails, téléphones et groupes y sont ajoutés, et les autres sont placés dans la corbeille, où vous pouvez les restaurer pendant 30 jours.", "{n} Kontakte in „{name}“ zusammenführen? Ihre E-Mail-Adressen, Telefonnummern und Gruppen werden übernommen, die anderen kommen in den Papierkorb, wo Sie sie 30 Tage lang wiederherstellen können.", "Mesclar {n} contatos em “{name}”? Os e-mails, telefones e grupos deles são adicionados a ele, e os outros vão para a Lixeira, onde você pode restaurá-los por 30 dias.", "Pagsamahin ang {n} contact sa “{name}”? Idaragdag dito ang kanilang mga email, telepono at grupo, at mapupunta ang iba sa Basurahan, kung saan maibabalik mo sila sa loob ng 30 araw."],
  ["Couldn't load the group.", "No se pudo cargar el grupo.", "Impossible de charger le groupe.", "Die Gruppe konnte nicht geladen werden.", "Não foi possível carregar o grupo.", "Hindi ma-load ang grupo."],
  ["Couldn't load the shared mailbox.", "No se pudo cargar el buzón compartido.", "Impossible de charger la boîte aux lettres partagée.", "Das geteilte Postfach konnte nicht geladen werden.", "Não foi possível carregar a caixa de correio compartilhada.", "Hindi ma-load ang shared mailbox."],
];

const pick = (i: number) => Object.fromEntries(ROWS.map((r) => [r[0], r[i]!]));
const area: AreaCatalog = { es: pick(1), fr: pick(2), de: pick(3), pt: pick(4), fil: pick(5) };
export default area;

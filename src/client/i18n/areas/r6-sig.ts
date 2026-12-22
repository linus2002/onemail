import type { AreaCatalog } from ".";

/** Texts added by sixth December 2026 audit (signatures and rename leftovers). Each row: English (the key), then es, fr, de, pt, fil. */
const ROWS: [string, string, string, string, string, string][] = [
  ["Design", "Diseño", "Design", "Gestalten", "Design", "Disenyo"],
  ["Many recipients see a linked logo only after they choose to show images, and the website that hosts it can see when your message is opened.",
    "Muchos destinatarios solo ven un logotipo enlazado después de elegir mostrar las imágenes, y el sitio web que lo aloja puede saber cuándo se abre tu mensaje.",
    "Beaucoup de destinataires ne voient un logo lié qu'après avoir choisi d'afficher les images, et le site qui l'héberge peut savoir quand votre message est ouvert.",
    "Viele Empfänger sehen ein verlinktes Logo erst, wenn sie Bilder anzeigen lassen, und die Website, auf der es liegt, kann sehen, wann Ihre Nachricht geöffnet wird.",
    "Muitos destinatários só veem um logotipo vinculado depois de escolherem mostrar as imagens, e o site que o hospeda pode ver quando sua mensagem é aberta.",
    "Maraming tatanggap ang makakakita lang ng naka-link na logo kapag pinili nilang ipakita ang mga larawan, at makikita ng website na nagho-host nito kung kailan binuksan ang mensahe mo."],
  ["Fields such as {field} are filled in with your details and the address you send from.",
    "Los campos como {field} se completan con tus datos y la dirección desde la que envías.",
    "Les champs comme {field} sont remplis avec vos informations et l'adresse depuis laquelle vous envoyez.",
    "Felder wie {field} werden mit Ihren Angaben und der Adresse ausgefüllt, von der Sie senden.",
    "Campos como {field} são preenchidos com seus dados e o endereço de onde você envia.",
    "Ang mga field gaya ng {field} ay pinupunan ng iyong mga detalye at ng address na pinagpapadalhan mo."],
];

const pick = (i: number) => Object.fromEntries(ROWS.map((r) => [r[0], r[i]!]));
const area: AreaCatalog = { es: pick(1), fr: pick(2), de: pick(3), pt: pick(4), fil: pick(5) };
export default area;

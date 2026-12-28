import type { AreaCatalog } from ".";

/** Texts added by the tenth December 2026 audit (sending, previews and deployment). Each row: English (the key), then es, fr, de, pt, fil. */
const ROWS: [string, string, string, string, string, string][] = [
  // Administrators' notification and Admin console → Status when the server holds outgoing mail (mail/sending-alerts.ts).
  ["Outgoing mail is temporarily held by the server; the server operator has been notified",
    "El servidor está reteniendo temporalmente el correo saliente; se avisó al operador del servidor",
    "Le serveur retient temporairement les e-mails sortants ; l'opérateur du serveur a été prévenu",
    "Ausgehende E-Mails werden vorübergehend vom Server zurückgehalten; der Serverbetreiber wurde benachrichtigt",
    "Os e-mails de saída estão temporariamente retidos pelo servidor; o operador do servidor foi avisado",
    "Pansamantalang hinahawakan ng server ang papalabas na mail; naabisuhan na ang operator ng server"],
  ["Held mail is sent automatically once the server can send again. Nothing needs to be changed in your organization.",
    "El correo retenido se envía automáticamente cuando el servidor pueda volver a enviar. No tienes que cambiar nada en tu organización.",
    "Les e-mails retenus sont envoyés automatiquement dès que le serveur peut de nouveau envoyer. Rien n'est à modifier dans votre organisation.",
    "Zurückgehaltene E-Mails werden automatisch gesendet, sobald der Server wieder senden kann. In Ihrer Organisation muss nichts geändert werden.",
    "Os e-mails retidos são enviados automaticamente assim que o servidor puder enviar de novo. Não é preciso mudar nada na sua organização.",
    "Awtomatikong ipapadala ang naka-hold na mail kapag makakapagpadala na ulit ang server. Walang kailangang baguhin sa iyong organisasyon."],
  // Domains → MTA-STS while the policy is served as "testing" (admin/domain-dns.ts).
  ["Served as \"testing\" while incoming mail (SMTP) runs without a TLS certificate. Once TLS works (Admin console → Status), choose \"enforce\" again here: it gets a new policy id, and publishing that id in the _mta-sts record makes senders that cached \"testing\" fetch \"enforce\" right away.",
    "Se sirve como \"testing\" mientras el correo entrante (SMTP) funcione sin certificado TLS. Cuando TLS funcione (Consola de administración → Estado), vuelve a elegir \"enforce\" aquí: recibe un nuevo id de política, y al publicar ese id en el registro _mta-sts los remitentes que guardaron \"testing\" obtienen \"enforce\" de inmediato.",
    "Servie en mode « testing » tant que le courrier entrant (SMTP) fonctionne sans certificat TLS. Dès que TLS fonctionne (Console d’administration → État), choisissez de nouveau « enforce » ici : la politique reçoit un nouvel id, et publier cet id dans l’enregistrement _mta-sts fait récupérer « enforce » immédiatement aux expéditeurs qui avaient gardé « testing ».",
    "Wird als „testing“ ausgeliefert, solange eingehende E-Mail (SMTP) ohne TLS-Zertifikat läuft. Sobald TLS funktioniert (Admin-Konsole → Status), wählen Sie hier wieder „enforce“: Die Richtlinie erhält eine neue ID, und wenn Sie diese im _mta-sts-Eintrag veröffentlichen, holen Absender, die „testing“ zwischengespeichert haben, sofort „enforce“.",
    "Servida como \"testing\" enquanto o e-mail recebido (SMTP) funciona sem certificado TLS. Quando o TLS funcionar (Console de administração → Status), escolha \"enforce\" de novo aqui: a política recebe um novo id, e publicar esse id no registro _mta-sts faz os remetentes que guardaram \"testing\" buscarem \"enforce\" na hora.",
    "Inihahain bilang \"testing\" habang tumatakbo ang papasok na mail (SMTP) nang walang TLS certificate. Kapag gumana na ang TLS (Admin console → Status), piliin ulit ang \"enforce\" dito: magkakaroon ito ng bagong policy id, at kapag na-publish ang id na iyon sa _mta-sts record, agad kukunin ng mga sender na nag-cache ng \"testing\" ang \"enforce\"."],
];

const pick = (i: number) => Object.fromEntries(ROWS.map((r) => [r[0], r[i]!]));
const area: AreaCatalog = { es: pick(1), fr: pick(2), de: pick(3), pt: pick(4), fil: pick(5) };
export default area;

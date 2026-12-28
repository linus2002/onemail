import type { AreaCatalog } from ".";

/** Texts added by the ninth December 2026 audit (sending, chat and smart views). Each row: English (the key), then es, fr, de, pt, fil. */
const ROWS: [string, string, string, string, string, string][] = [
  // Administrators' notification when the server's mail relay refuses its login or sender (mail/sending-alerts.ts).
  ["Outgoing mail is paused: the mail relay refused the server's login or sender address",
    "El correo saliente está en pausa: el servidor de retransmisión rechazó el inicio de sesión o la dirección del remitente del servidor",
    "L'envoi des e-mails est suspendu : le relais de messagerie a refusé l'identifiant ou l'adresse d'expéditeur du serveur",
    "Ausgehende E-Mails sind angehalten: Das Mail-Relay hat die Anmeldung oder die Absenderadresse des Servers abgelehnt",
    "O envio de e-mails está pausado: o relay de e-mail recusou o login ou o endereço de remetente do servidor",
    "Naka-pause ang papalabas na mail: tinanggihan ng mail relay ang login o sender address ng server"],
  ["Check the relay user name and password (SMTP_RELAY_USER, SMTP_RELAY_PASS) and which sender addresses the relay allows. Held mail is tried again every few minutes.",
    "Revisa el usuario y la contraseña del servidor de retransmisión (SMTP_RELAY_USER, SMTP_RELAY_PASS) y qué direcciones de remitente permite. El correo retenido se vuelve a intentar cada pocos minutos.",
    "Vérifiez le nom d'utilisateur et le mot de passe du relais (SMTP_RELAY_USER, SMTP_RELAY_PASS) et les adresses d'expéditeur qu'il autorise. Les e-mails en attente sont réessayés toutes les quelques minutes.",
    "Prüfen Sie Benutzernamen und Passwort des Relays (SMTP_RELAY_USER, SMTP_RELAY_PASS) und welche Absenderadressen das Relay zulässt. Zurückgehaltene E-Mails werden alle paar Minuten erneut versucht.",
    "Verifique o usuário e a senha do relay (SMTP_RELAY_USER, SMTP_RELAY_PASS) e quais endereços de remetente o relay permite. Os e-mails retidos são tentados novamente a cada poucos minutos.",
    "Tingnan ang user name at password ng relay (SMTP_RELAY_USER, SMTP_RELAY_PASS) at kung aling mga sender address ang pinapayagan ng relay. Sinusubukan ulit ang naka-hold na mail bawat ilang minuto."],
  ["{message} The relay answered: {detail}",
    "{message} Respuesta del servidor de retransmisión: {detail}",
    "{message} Réponse du relais : {detail}",
    "{message} Antwort des Relays: {detail}",
    "{message} Resposta do relay: {detail}",
    "{message} Sagot ng relay: {detail}"],
];

const pick = (i: number) => Object.fromEntries(ROWS.map((r) => [r[0], r[i]!]));
const area: AreaCatalog = { es: pick(1), fr: pick(2), de: pick(3), pt: pick(4), fil: pick(5) };
export default area;

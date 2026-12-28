import type { AreaCatalog } from ".";

/** Texts added by the tenth December 2026 audit (mail-app access). Each row: English (the key), then es, fr, de, pt, fil. */
const ROWS: [string, string, string, string, string, string][] = [
  // Admin console → Status: the dav service refuses every app (no TLS, no trusted proxy).
  ["Refusing apps: no HTTPS",
    "Rechaza las apps: sin HTTPS",
    "Refuse les applications : pas de HTTPS",
    "Lehnt Apps ab: kein HTTPS",
    "Recusando apps: sem HTTPS",
    "Tinatanggihan ang mga app: walang HTTPS"],
  ["Calendar and contacts sync refuses every app: it has no TLS certificate and no trusted HTTPS proxy in front. Set DAV_PUBLIC_URL to its https:// address behind your proxy (or TRUSTED_PROXIES, or DAV_TLS_KEY / DAV_TLS_CERT) and restart dav. See DEPLOYMENT.md.",
    "La sincronización de calendarios y contactos rechaza todas las apps: no tiene certificado TLS ni un proxy HTTPS de confianza delante. Configura DAV_PUBLIC_URL con su dirección https:// detrás de tu proxy (o TRUSTED_PROXIES, o DAV_TLS_KEY / DAV_TLS_CERT) y reinicia dav. Consulta DEPLOYMENT.md.",
    "La synchronisation des agendas et des contacts refuse toutes les applications : elle n'a ni certificat TLS ni proxy HTTPS de confiance devant elle. Définissez DAV_PUBLIC_URL sur son adresse https:// derrière votre proxy (ou TRUSTED_PROXIES, ou DAV_TLS_KEY / DAV_TLS_CERT) et redémarrez dav. Voir DEPLOYMENT.md.",
    "Die Kalender- und Kontaktsynchronisierung lehnt alle Apps ab: Sie hat weder ein TLS-Zertifikat noch einen vertrauenswürdigen HTTPS-Proxy davor. Setzen Sie DAV_PUBLIC_URL auf ihre https://-Adresse hinter Ihrem Proxy (oder TRUSTED_PROXIES bzw. DAV_TLS_KEY / DAV_TLS_CERT) und starten Sie dav neu. Siehe DEPLOYMENT.md.",
    "A sincronização de agendas e contatos recusa todos os apps: ela não tem certificado TLS nem um proxy HTTPS confiável na frente. Defina DAV_PUBLIC_URL com o endereço https:// atrás do seu proxy (ou TRUSTED_PROXIES, ou DAV_TLS_KEY / DAV_TLS_CERT) e reinicie o dav. Veja DEPLOYMENT.md.",
    "Tinatanggihan ng pag-sync ng kalendaryo at contact ang bawat app: wala itong TLS certificate at walang pinagkakatiwalaang HTTPS proxy sa harap. Itakda ang DAV_PUBLIC_URL sa https:// na address nito sa likod ng iyong proxy (o TRUSTED_PROXIES, o DAV_TLS_KEY / DAV_TLS_CERT) at i-restart ang dav. Tingnan ang DEPLOYMENT.md."],
  // Settings → Mail apps and the admin console: blocking or wiping an ActiveSync device.
  ["Its app password \"{app}\" is revoked too; other apps using it stop working.",
    "Su contraseña de aplicación \"{app}\" también se revoca; las demás apps que la usan dejarán de funcionar.",
    "Son mot de passe d'application « {app} » est aussi révoqué ; les autres applications qui l'utilisent cesseront de fonctionner.",
    "Sein App-Passwort „{app}“ wird ebenfalls widerrufen; andere Apps, die es verwenden, funktionieren dann nicht mehr.",
    "A senha de app \"{app}\" dele também é revogada; outros apps que a usam param de funcionar.",
    "Babawiin din ang app password nitong \"{app}\"; titigil ang ibang app na gumagamit nito."],
  ["Its app password \"{app}\" is revoked once the wipe is done.",
    "Su contraseña de aplicación \"{app}\" se revoca cuando termine el borrado.",
    "Son mot de passe d'application « {app} » est révoqué une fois l'effacement effectué.",
    "Sein App-Passwort „{app}“ wird widerrufen, sobald das Löschen erfolgt ist.",
    "A senha de app \"{app}\" dele é revogada quando a limpeza terminar.",
    "Babawiin ang app password nitong \"{app}\" kapag tapos na ang pag-wipe."],
  ["It signs in with the account password: change the password too, or it can sign in again as a new device.",
    "Inicia sesión con la contraseña de la cuenta: cambia también la contraseña o podrá volver a iniciar sesión como un dispositivo nuevo.",
    "Il se connecte avec le mot de passe du compte : changez aussi le mot de passe, sinon il pourra se reconnecter comme un nouvel appareil.",
    "Es meldet sich mit dem Kontopasswort an: Ändern Sie auch das Passwort, sonst kann es sich als neues Gerät wieder anmelden.",
    "Ele entra com a senha da conta: altere a senha também, ou ele poderá entrar de novo como um novo dispositivo.",
    "Nagsa-sign in ito gamit ang password ng account: palitan din ang password, kung hindi ay makakapag-sign in ito ulit bilang bagong device."],
  ["Change the account password too: the device signed in with it.",
    "Cambia también la contraseña de la cuenta: el dispositivo inició sesión con ella.",
    "Changez aussi le mot de passe du compte : l'appareil s'est connecté avec.",
    "Ändern Sie auch das Kontopasswort: Das Gerät hat sich damit angemeldet.",
    "Altere também a senha da conta: o dispositivo entrou com ela.",
    "Palitan din ang password ng account: ito ang ginamit ng device sa pag-sign in."],
  ["Signed in with the account password: change it so the device can't sign in again.",
    "Inició sesión con la contraseña de la cuenta: cámbiala para que el dispositivo no pueda volver a iniciar sesión.",
    "Connecté avec le mot de passe du compte : changez-le pour que l'appareil ne puisse plus se reconnecter.",
    "Mit dem Kontopasswort angemeldet: Ändern Sie es, damit sich das Gerät nicht wieder anmelden kann.",
    "Entrou com a senha da conta: altere-a para que o dispositivo não possa entrar de novo.",
    "Nag-sign in gamit ang password ng account: palitan ito para hindi na makapag-sign in ulit ang device."],
];

const pick = (i: number) => Object.fromEntries(ROWS.map((r) => [r[0], r[i]!]));
const area: AreaCatalog = { es: pick(1), fr: pick(2), de: pick(3), pt: pick(4), fil: pick(5) };
export default area;

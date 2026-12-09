import type { AreaCatalog } from ".";

/** Texts added by the December 2026 fixes. Each row: English (the key), then es, fr, de, pt, fil. */
const ROWS: [string, string, string, string, string, string][] = [
  ["Replace your key for {address} with a new one? People will need your new public key; mail encrypted to the old key can still be opened here.",
    "¿Reemplazar tu clave para {address} por una nueva? Los demás necesitarán tu nueva clave pública; el correo cifrado con la clave anterior se podrá seguir abriendo aquí.",
    "Remplacer votre clé pour {address} par une nouvelle ? Vos correspondants auront besoin de votre nouvelle clé publique ; les messages chiffrés avec l'ancienne clé pourront toujours être ouverts ici.",
    "Ihren Schlüssel für {address} durch einen neuen ersetzen? Andere brauchen dann Ihren neuen öffentlichen Schlüssel; mit dem alten Schlüssel verschlüsselte Mails lassen sich hier weiterhin öffnen.",
    "Substituir sua chave para {address} por uma nova? As pessoas vão precisar da sua nova chave pública; e-mails criptografados com a chave antiga ainda poderão ser abertos aqui.",
    "Palitan ng bago ang iyong key para sa {address}? Kakailanganin ng iba ang bago mong public key; mabubuksan pa rin dito ang mail na naka-encrypt sa lumang key."],
  ["Create a new key", "Crear una clave nueva", "Créer une nouvelle clé", "Neuen Schlüssel erstellen", "Criar uma nova chave", "Gumawa ng bagong key"],
  ["Replace with a new key", "Reemplazar por una clave nueva", "Remplacer par une nouvelle clé", "Durch neuen Schlüssel ersetzen", "Substituir por uma nova chave", "Palitan ng bagong key"],
  ["Keys you add here are shared with everyone in your organization, because you're an administrator. Keys found automatically are shared too.",
    "Las claves que añadas aquí se comparten con toda tu organización, porque eres administrador. Las claves encontradas automáticamente también se comparten.",
    "Les clés que vous ajoutez ici sont partagées avec toute votre organisation, car vous êtes administrateur. Les clés trouvées automatiquement sont aussi partagées.",
    "Schlüssel, die Sie hier hinzufügen, gelten für Ihre gesamte Organisation, weil Sie Administrator sind. Automatisch gefundene Schlüssel werden ebenfalls geteilt.",
    "As chaves que você adicionar aqui são compartilhadas com toda a sua organização, porque você é administrador. As chaves encontradas automaticamente também são compartilhadas.",
    "Ibinabahagi sa buong organisasyon mo ang mga key na idaragdag mo rito, dahil administrator ka. Ibinabahagi rin ang mga key na awtomatikong nahanap."],
  ["Keys you add here are yours alone: nobody else in your organization uses them. Keys found automatically, and keys your administrators add, are shared with the organization.",
    "Las claves que añadas aquí son solo tuyas: nadie más de tu organización las usa. Las claves encontradas automáticamente y las que añaden tus administradores se comparten con la organización.",
    "Les clés que vous ajoutez ici ne servent qu'à vous : personne d'autre dans votre organisation ne les utilise. Les clés trouvées automatiquement et celles ajoutées par vos administrateurs sont partagées avec l'organisation.",
    "Schlüssel, die Sie hier hinzufügen, gelten nur für Sie: Niemand sonst in Ihrer Organisation verwendet sie. Automatisch gefundene Schlüssel und solche, die Ihre Administratoren hinzufügen, gelten für die ganze Organisation.",
    "As chaves que você adicionar aqui são só suas: ninguém mais na sua organização as usa. As chaves encontradas automaticamente e as adicionadas pelos administradores são compartilhadas com a organização.",
    "Sa iyo lang ang mga key na idaragdag mo rito: walang ibang gagamit nito sa organisasyon mo. Ibinabahagi sa organisasyon ang mga key na awtomatikong nahanap at ang mga idinagdag ng mga administrator."],
  ["Imported by you (only you)", "Importada por ti (solo para ti)", "Importée par vous (pour vous seul)", "Von Ihnen importiert (nur für Sie)", "Importada por você (só para você)", "In-import mo (para sa iyo lang)"],
  ["Imported by an administrator", "Importada por un administrador", "Importée par un administrateur", "Von einem Administrator importiert", "Importada por um administrador", "In-import ng isang administrator"],
  ["Shared with the organization", "Compartida con la organización", "Partagée avec l'organisation", "Mit der Organisation geteilt", "Compartilhada com a organização", "Ibinahagi sa organisasyon"],
  ["Remove this key for {email}? You won't use it any more.", "¿Quitar esta clave de {email}? Ya no la usarás.", "Retirer cette clé pour {email} ? Vous ne l'utiliserez plus.", "Diesen Schlüssel für {email} entfernen? Sie verwenden ihn dann nicht mehr.", "Remover esta chave de {email}? Você não vai mais usá-la.", "Alisin ang key na ito para kay {email}? Hindi mo na ito gagamitin."],
  ["Remove this key for {email} for everyone in the organization?", "¿Quitar esta clave de {email} para toda la organización?", "Retirer cette clé pour {email} pour toute l'organisation ?", "Diesen Schlüssel für {email} für die gesamte Organisation entfernen?", "Remover esta chave de {email} para toda a organização?", "Alisin ang key na ito para kay {email} para sa buong organisasyon?"],
  ["Only part of this message was signed. Only the signed part is shown.", "Solo una parte de este mensaje estaba firmada. Solo se muestra la parte firmada.", "Seule une partie de ce message était signée. Seule la partie signée est affichée.", "Nur ein Teil dieser Nachricht war signiert. Es wird nur der signierte Teil angezeigt.", "Só uma parte desta mensagem estava assinada. Só a parte assinada é exibida.", "Bahagi lang ng mensaheng ito ang naka-sign. Ang naka-sign na bahagi lang ang ipinapakita."],
];

const pick = (i: number) => Object.fromEntries(ROWS.map((r) => [r[0], r[i]!]));
const area: AreaCatalog = { es: pick(1), fr: pick(2), de: pick(3), pt: pick(4), fil: pick(5) };
export default area;

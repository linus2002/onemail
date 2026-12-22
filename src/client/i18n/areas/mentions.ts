import type { AreaCatalog } from ".";

/** Colleagues and groups offered while addressing mail, "@" mentions, the Bcc button, and the signature designer. Each row: English (the key), then es, fr, de, pt, fil. */
const ROWS: [string, string, string, string, string, string][] = [
  ["Colleague", "Compañero", "Collègue", "Kollege/Kollegin", "Colega", "Katrabaho"],
  ["People and groups in your organization", "Personas y grupos de tu organización", "Personnes et groupes de votre organisation", "Personen und Gruppen in Ihrer Organisation", "Pessoas e grupos da sua organização", "Mga tao at grupo sa iyong organisasyon"],
  ["Mention someone", "Mencionar a alguien", "Mentionner quelqu'un", "Jemanden erwähnen", "Mencionar alguém", "Banggitin ang isang tao"],
  ["Mention someone: they're added to To", "Menciona a alguien: se añade a Para", "Mentionnez quelqu'un : la personne est ajoutée au champ À", "Jemanden erwähnen: Die Person wird zu An hinzugefügt", "Mencione alguém: a pessoa é adicionada a Para", "Banggitin ang isang tao: idaragdag siya sa Para kay"],
  // Signature designer, the Bcc button, and the suggestion card
  ["(not set)", "(sin definir)", "(non défini)", "(nicht festgelegt)", "(não definido)", "(hindi nakatakda)"],
  ["Add Bcc recipients: they get the message, and the others don't see them", "Añadir destinatarios en Cco: reciben el mensaje y los demás no los ven", "Ajouter des destinataires en Cci : ils reçoivent le message sans que les autres les voient", "Bcc-Empfänger hinzufügen: Sie erhalten die Nachricht, die anderen sehen sie nicht", "Adicionar destinatários em Cco: recebem a mensagem e os outros não os veem", "Magdagdag ng Bcc: matatanggap nila ang mensahe at hindi sila makikita ng iba"],
  ["Bcc field", "Campo Cco", "Champ Cci", "Bcc-Feld", "Campo Cco", "Field ng Bcc"],
  ["Build a branded signature from a layout, your logo and colours", "Crea una firma de marca a partir de un diseño, tu logotipo y tus colores", "Créez une signature à l'image de votre marque à partir d'une mise en page, de votre logo et de vos couleurs", "Eine Signatur im Firmendesign aus Layout, Logo und Farben erstellen", "Crie uma assinatura com a sua marca a partir de um layout, do seu logotipo e das suas cores", "Gumawa ng branded na signature mula sa layout, logo at kulay mo"],
  ["Copy address", "Copiar dirección", "Copier l'adresse", "Adresse kopieren", "Copiar endereço", "Kopyahin ang address"],
  ["Design a signature", "Diseñar una firma", "Concevoir une signature", "Signatur gestalten", "Criar uma assinatura", "Magdisenyo ng signature"],
  ["Design with a logo and colours…", "Diseñar con logotipo y colores…", "Concevoir avec un logo et des couleurs…", "Mit Logo und Farben gestalten…", "Criar com logotipo e cores…", "Magdisenyo gamit ang logo at kulay…"],
  ["Details for each person", "Datos de cada persona", "Informations de chaque personne", "Angaben zu jeder Person", "Dados de cada pessoa", "Mga detalye ng bawat tao"],
  ["Details with a coloured line, no logo.", "Datos con una línea de color, sin logotipo.", "Informations avec une ligne de couleur, sans logo.", "Angaben mit einer farbigen Linie, ohne Logo.", "Dados com uma linha colorida, sem logotipo.", "Mga detalye na may kulay na linya, walang logo."],
  ["Enter a web address such as www.example.com.", "Escribe una dirección web como www.example.com.", "Saisissez une adresse web comme www.example.com.", "Geben Sie eine Webadresse wie www.example.com ein.", "Digite um endereço web como www.example.com.", "Maglagay ng web address tulad ng www.example.com."],
  ["Fields such as {field} are filled in for each person when they write.", "Los campos como {field} se rellenan para cada persona cuando escribe.", "Les champs comme {field} sont remplis pour chaque personne quand elle écrit.", "Felder wie {field} werden beim Schreiben für jede Person ausgefüllt.", "Campos como {field} são preenchidos para cada pessoa quando ela escreve.", "Ang mga field tulad ng {field} ay pinupunan para sa bawat tao kapag sumusulat sila."],
  ["First part", "Primera parte", "Première partie", "Erster Teil", "Primeira parte", "Unang bahagi"],
  ["Last line", "Última línea", "Dernière ligne", "Letzte Zeile", "Última linha", "Huling linya"],
  ["Layout", "Diseño", "Mise en page", "Layout", "Layout", "Layout"],
  ["Logo above", "Logotipo arriba", "Logo au-dessus", "Logo oben", "Logotipo acima", "Logo sa itaas"],
  ["Logo beside", "Logotipo al lado", "Logo à côté", "Logo daneben", "Logotipo ao lado", "Logo sa tabi"],
  ["Logo image address", "Dirección de la imagen del logotipo", "Adresse de l'image du logo", "Adresse des Logobilds", "Endereço da imagem do logotipo", "Address ng larawan ng logo"],
  ["Logo on the left, a coloured line, details on the right.", "Logotipo a la izquierda, una línea de color y los datos a la derecha.", "Logo à gauche, une ligne de couleur, informations à droite.", "Logo links, eine farbige Linie, Angaben rechts.", "Logotipo à esquerda, uma linha colorida e os dados à direita.", "Logo sa kaliwa, may kulay na linya, mga detalye sa kanan."],
  ["Logo on top, details underneath.", "Logotipo arriba y datos debajo.", "Logo en haut, informations en dessous.", "Logo oben, Angaben darunter.", "Logotipo em cima e dados embaixo.", "Logo sa itaas, mga detalye sa ilalim."],
  ["Main colour", "Color principal", "Couleur principale", "Hauptfarbe", "Cor principal", "Pangunahing kulay"],
  ["My signature", "Mi firma", "Ma signature", "Meine Signatur", "Minha assinatura", "Aking signature"],
  ["Or type the company name as a wordmark in two colours:", "O escribe el nombre de la empresa como logotipo de texto en dos colores:", "Ou saisissez le nom de l'entreprise comme logo texte en deux couleurs :", "Oder geben Sie den Firmennamen als Schriftzug in zwei Farben ein:", "Ou digite o nome da empresa como logotipo de texto em duas cores:", "O i-type ang pangalan ng kumpanya bilang wordmark sa dalawang kulay:"],
  ["Remove logo", "Quitar logotipo", "Retirer le logo", "Logo entfernen", "Remover logotipo", "Alisin ang logo"],
  ["Replace", "Reemplazar", "Remplacer", "Ersetzen", "Substituir", "Palitan"],
  ["Replace the current signature with this design?", "¿Reemplazar la firma actual por este diseño?", "Remplacer la signature actuelle par ce modèle ?", "Die aktuelle Signatur durch diesen Entwurf ersetzen?", "Substituir a assinatura atual por este design?", "Palitan ang kasalukuyang signature ng disenyong ito?"],
  ["Second colour", "Segundo color", "Deuxième couleur", "Zweite Farbe", "Segunda cor", "Pangalawang kulay"],
  ["Second part", "Segunda parte", "Deuxième partie", "Zweiter Teil", "Segunda parte", "Ikalawang bahagi"],
  ["Tagline", "Eslogan", "Slogan", "Slogan", "Slogan", "Tagline"],
  ["Text only", "Solo texto", "Texte seul", "Nur Text", "Somente texto", "Text lang"],
  ["The address of your company's logo image, for example from its website. Leave it empty to use a wordmark:", "La dirección de la imagen del logotipo de tu empresa, por ejemplo de su sitio web. Déjala vacía para usar un logotipo de texto:", "L'adresse de l'image du logo de votre entreprise, par exemple sur son site web. Laissez vide pour utiliser un logo texte :", "Die Adresse des Logobilds Ihrer Firma, zum Beispiel von deren Website. Leer lassen, um einen Schriftzug zu verwenden:", "O endereço da imagem do logotipo da sua empresa, por exemplo do site dela. Deixe vazio para usar um logotipo de texto:", "Ang address ng larawan ng logo ng kumpanya mo, halimbawa mula sa website nito. Iwanang blangko para gumamit ng wordmark:"],
  ["Upload logo", "Subir logotipo", "Importer un logo", "Logo hochladen", "Enviar logotipo", "Mag-upload ng logo"],
  ["Use an image address that starts with https://.", "Usa una dirección de imagen que empiece por https://.", "Utilisez une adresse d'image qui commence par https://.", "Verwenden Sie eine Bildadresse, die mit https:// beginnt.", "Use um endereço de imagem que comece com https://.", "Gumamit ng image address na nagsisimula sa https://."],
  ["Use this design", "Usar este diseño", "Utiliser ce modèle", "Diesen Entwurf verwenden", "Usar este design", "Gamitin ang disenyong ito"],
  ["Website", "Sitio web", "Site web", "Website", "Site", "Website"],
  ["Wordmark, first part", "Logotipo de texto, primera parte", "Logo texte, première partie", "Schriftzug, erster Teil", "Logotipo de texto, primeira parte", "Wordmark, unang bahagi"],
  ["Wordmark, second part", "Logotipo de texto, segunda parte", "Logo texte, deuxième partie", "Schriftzug, zweiter Teil", "Logotipo de texto, segunda parte", "Wordmark, ikalawang bahagi"],
  ["You can still change any text after using the design.", "Puedes cambiar cualquier texto después de usar el diseño.", "Vous pourrez encore modifier tout le texte après avoir utilisé le modèle.", "Sie können jeden Text nach dem Übernehmen des Entwurfs noch ändern.", "Você ainda pode alterar qualquer texto depois de usar o design.", "Mababago mo pa rin ang anumang text pagkatapos gamitin ang disenyo."],
  ["e.g. Asia · Oceania · Latin America", "p. ej., Asia · Oceanía · América Latina", "p. ex. Asie · Océanie · Amérique latine", "z. B. Asien · Ozeanien · Lateinamerika", "ex.: Ásia · Oceania · América Latina", "hal. Asya · Oceania · Latin America"],
  ["e.g. Your compassionate health ally", "p. ej., Tu aliado en salud", "p. ex. Votre partenaire santé", "z. B. Ihr Partner für Gesundheit", "ex.: Seu aliado em saúde", "hal. Ang iyong kaagapay sa kalusugan"],
];

const pick = (i: number) => Object.fromEntries(ROWS.map((r) => [r[0], r[i]!]));
const area: AreaCatalog = { es: pick(1), fr: pick(2), de: pick(3), pt: pick(4), fil: pick(5) };
export default area;

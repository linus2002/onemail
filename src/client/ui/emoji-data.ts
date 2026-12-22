/** A compact built-in emoji list (no extra package), with English names used only for search, plus the pure helpers behind the picker. */

export type EmojiCategory = "smileys" | "people" | "nature" | "food" | "activities" | "travel" | "objects" | "symbols";
export interface Emoji { char: string; name: string; cat: EmojiCategory }

// "char name, char name, …" per category: names are lower case English words separated by spaces.
const RAW: Record<EmojiCategory, string> = {
  smileys:
    "😀 grinning face,😃 grinning face big eyes,😄 grinning smiling eyes,😁 beaming face,😆 laughing squinting,😅 sweat smile,🤣 rolling on the floor laughing,😂 tears of joy,🙂 slightly smiling,🙃 upside down,😉 wink,😊 smiling blush,😇 halo innocent,🥰 smiling hearts love,😍 heart eyes,🤩 star struck,😘 blowing a kiss,😗 kissing,😚 kissing closed eyes,😙 kissing smiling eyes,😋 yum delicious,😛 tongue out,😜 winking tongue,🤪 zany crazy,😝 squinting tongue,🤑 money mouth,🤗 hugging,🤭 hand over mouth,🤫 shushing quiet,🤔 thinking,🤐 zipper mouth,🤨 raised eyebrow,😐 neutral,😑 expressionless,😶 no mouth,😏 smirk,😒 unamused,🙄 rolling eyes,😬 grimacing,🤥 lying,😌 relieved,😔 pensive,😪 sleepy,🤤 drooling,😴 sleeping,😷 mask sick,🤒 thermometer ill,🤕 bandage hurt,🤢 nauseated,🤮 vomiting,🤧 sneezing,🥵 hot,🥶 cold,🥴 woozy,😵 dizzy,🤯 exploding head mind blown,🤠 cowboy,🥳 partying celebration,😎 sunglasses cool,🤓 nerd,🧐 monocle,😕 confused,😟 worried,🙁 slightly frowning,☹️ frowning,😮 open mouth,😯 hushed,😲 astonished,😳 flushed,🥺 pleading,😦 frowning open mouth,😧 anguished,😨 fearful,😰 anxious sweat,😥 sad relieved,😢 crying,😭 loudly crying sob,😱 screaming fear,😖 confounded,😣 persevering,😞 disappointed,😓 downcast sweat,😩 weary,😫 tired,🥱 yawning,😤 steam nose triumph,😡 pouting angry,😠 angry,🤬 cursing,😈 smiling devil,👿 angry devil,💀 skull,☠️ skull crossbones,💩 poop,🤡 clown,👹 ogre,👺 goblin,👻 ghost,👽 alien,👾 space invader,🤖 robot,😺 grinning cat,😸 grinning cat smiling eyes,😹 cat tears of joy,😻 cat heart eyes,😼 cat wry smile,😽 kissing cat,🙀 weary cat,😿 crying cat,😾 pouting cat,🙈 see no evil monkey,🙉 hear no evil monkey,🙊 speak no evil monkey",
  people:
    "👋 waving hand hello,🤚 raised back of hand,🖐️ hand fingers splayed,✋ raised hand,🖖 vulcan salute,👌 ok hand,🤌 pinched fingers,🤏 pinching hand,✌️ victory peace,🤞 crossed fingers luck,🤟 love you gesture,🤘 horns rock,🤙 call me,👈 pointing left,👉 pointing right,👆 pointing up,👇 pointing down,☝️ index pointing up,👍 thumbs up like yes,👎 thumbs down dislike no,✊ raised fist,👊 fist bump punch,🤛 left fist,🤜 right fist,👏 clapping hands applause,🙌 raising hands celebration,👐 open hands,🤲 palms up together,🤝 handshake agreement,🙏 folded hands please thanks pray,✍️ writing hand,💅 nail polish,🤳 selfie,💪 flexed biceps strong,🧠 brain,👀 eyes look,👁️ eye,👅 tongue,👄 mouth,👶 baby,🧒 child,👦 boy,👧 girl,🧑 person,👱 blond person,👨 man,🧔 bearded person,👩 woman,🧓 older person,👴 old man,👵 old woman,🙍 person frowning,🙎 person pouting,🙅 person gesturing no,🙆 person gesturing ok,💁 person tipping hand,🙋 person raising hand,🧏 deaf person,🙇 person bowing,🤦 facepalm,🤷 shrug,👮 police officer,🕵️ detective,💂 guard,👷 construction worker,🤴 prince,👸 princess,👳 person wearing turban,🤵 person in tuxedo,👰 person with veil,🤰 pregnant,🤱 breastfeeding,👼 baby angel,🎅 santa claus,🤶 mrs claus,🦸 superhero,🦹 supervillain,🧙 mage,🧚 fairy,🧛 vampire,🧜 merperson,🧝 elf,🧞 genie,🧟 zombie,💆 massage,💇 haircut,🚶 person walking,🏃 person running,💃 woman dancing,🕺 man dancing,👯 people with bunny ears,🧖 person in steamy room,🧗 person climbing,👪 family,👫 couple holding hands,💏 kiss,💑 couple with heart,🗣️ speaking head,👤 bust silhouette,👥 busts silhouette group,👣 footprints",
  nature:
    "🐶 dog face,🐱 cat face,🐭 mouse face,🐹 hamster,🐰 rabbit face,🦊 fox,🐻 bear,🐼 panda,🐨 koala,🐯 tiger face,🦁 lion,🐮 cow face,🐷 pig face,🐸 frog,🐵 monkey face,🐔 chicken,🐧 penguin,🐦 bird,🐤 baby chick,🦆 duck,🦅 eagle,🦉 owl,🦇 bat,🐺 wolf,🐗 boar,🐴 horse face,🦄 unicorn,🐝 honeybee,🐛 bug,🦋 butterfly,🐌 snail,🐞 lady beetle,🐜 ant,🕷️ spider,🐢 turtle,🐍 snake,🦎 lizard,🐙 octopus,🦑 squid,🦀 crab,🐠 tropical fish,🐟 fish,🐬 dolphin,🐳 spouting whale,🦈 shark,🐊 crocodile,🐅 tiger,🐆 leopard,🦓 zebra,🐘 elephant,🦒 giraffe,🐪 camel,🐄 cow,🐎 horse,🐖 pig,🐑 ewe sheep,🐐 goat,🐕 dog,🐈 cat,🐓 rooster,🦃 turkey,🕊️ dove peace,🐇 rabbit,🐁 mouse,🐿️ chipmunk,🦔 hedgehog,🐾 paw prints,🐉 dragon,🌵 cactus,🎄 christmas tree,🌲 evergreen tree,🌳 deciduous tree,🌴 palm tree,🌱 seedling,🌿 herb,☘️ shamrock,🍀 four leaf clover,🍁 maple leaf,🍂 fallen leaf,🍃 leaf fluttering,🍄 mushroom,💐 bouquet,🌷 tulip,🌹 rose,🥀 wilted flower,🌺 hibiscus,🌸 cherry blossom,🌼 blossom,🌻 sunflower,🌞 sun with face,🌝 full moon face,🌛 first quarter moon face,🌚 new moon face,🌕 full moon,🌙 crescent moon,🌎 globe americas,🌍 globe europe africa,🌏 globe asia australia,🪐 ringed planet,⭐ star,🌟 glowing star,✨ sparkles,⚡ high voltage lightning,🔥 fire,🌈 rainbow,☀️ sun,🌤️ sun behind small cloud,⛅ sun behind cloud,☁️ cloud,🌧️ cloud with rain,⛈️ cloud with lightning and rain,🌩️ lightning,❄️ snowflake,☃️ snowman,⛄ snowman without snow,🌬️ wind face,💨 dashing away,🌪️ tornado,🌫️ fog,🌊 water wave,💧 droplet,☔ umbrella with rain",
  food:
    "🍏 green apple,🍎 red apple,🍐 pear,🍊 tangerine orange,🍋 lemon,🍌 banana,🍉 watermelon,🍇 grapes,🍓 strawberry,🫐 blueberries,🍈 melon,🍒 cherries,🍑 peach,🥭 mango,🍍 pineapple,🥥 coconut,🥝 kiwi,🍅 tomato,🍆 eggplant,🥑 avocado,🥦 broccoli,🥬 leafy green,🥒 cucumber,🌶️ hot pepper,🌽 corn,🥕 carrot,🧄 garlic,🧅 onion,🥔 potato,🍠 roasted sweet potato,🥐 croissant,🥯 bagel,🍞 bread,🥖 baguette,🥨 pretzel,🧀 cheese,🥚 egg,🍳 cooking fried egg,🧈 butter,🥞 pancakes,🧇 waffle,🥓 bacon,🥩 cut of meat,🍗 poultry leg,🍖 meat on bone,🌭 hot dog,🍔 hamburger burger,🍟 french fries,🍕 pizza,🥪 sandwich,🌮 taco,🌯 burrito,🥗 green salad,🥘 shallow pan of food,🍝 spaghetti pasta,🍜 steaming bowl noodles ramen,🍲 pot of food,🍛 curry rice,🍣 sushi,🍱 bento box,🥟 dumpling,🍤 fried shrimp,🍙 rice ball,🍚 cooked rice,🍘 rice cracker,🍥 fish cake,🥮 moon cake,🍢 oden,🍡 dango,🍧 shaved ice,🍨 ice cream,🍦 soft ice cream,🥧 pie,🧁 cupcake,🍰 shortcake,🎂 birthday cake,🍮 custard,🍭 lollipop,🍬 candy,🍫 chocolate bar,🍿 popcorn,🍩 doughnut,🍪 cookie,🌰 chestnut,🥜 peanuts,🍯 honey pot,🥛 glass of milk,🍼 baby bottle,☕ hot beverage coffee tea,🍵 teacup,🧃 beverage box juice,🥤 cup with straw,🧋 bubble tea,🍶 sake,🍺 beer mug,🍻 clinking beer mugs cheers,🥂 clinking glasses toast,🍷 wine glass,🥃 tumbler glass,🍸 cocktail glass,🍹 tropical drink,🧉 mate,🧊 ice,🥢 chopsticks,🍽️ fork and knife with plate,🍴 fork and knife,🥄 spoon",
  activities:
    "⚽ soccer ball football,🏀 basketball,🏈 american football,⚾ baseball,🥎 softball,🎾 tennis,🏐 volleyball,🏉 rugby football,🥏 flying disc,🎱 pool 8 ball,🏓 ping pong,🏸 badminton,🏒 ice hockey,🏑 field hockey,🥍 lacrosse,🏏 cricket game,⛳ flag in hole golf,🏹 bow and arrow,🎣 fishing pole,🥊 boxing glove,🥋 martial arts uniform,🎽 running shirt,🛹 skateboard,⛸️ ice skate,🎿 skis,⛷️ skier,🏂 snowboarder,🏋️ person lifting weights,🤸 cartwheel,⛹️ person bouncing ball,🤺 fencing,🤾 handball,🏌️ golfing,🏇 horse racing,🧘 yoga lotus position,🏄 surfing,🏊 swimming,🚴 biking,🚵 mountain biking,🏆 trophy,🥇 first place gold medal,🥈 second place silver medal,🥉 third place bronze medal,🏅 sports medal,🎖️ military medal,🎗️ reminder ribbon,🎫 ticket,🎟️ admission tickets,🎪 circus tent,🎭 performing arts,🎨 artist palette,🎬 clapper board,🎤 microphone,🎧 headphone,🎼 musical score,🎹 musical keyboard piano,🥁 drum,🎷 saxophone,🎺 trumpet,🎸 guitar,🎻 violin,🎲 game die,♟️ chess pawn,🎯 direct hit target,🎳 bowling,🎮 video game,🧩 puzzle piece,🎉 party popper celebration tada,🎊 confetti ball,🎈 balloon,🎁 wrapped gift present,🎀 ribbon,🎃 jack o lantern halloween,🎆 fireworks,🎇 sparkler,🧨 firecracker",
  travel:
    "🚗 automobile car,🚕 taxi,🚙 sport utility vehicle,🚌 bus,🚎 trolleybus,🏎️ racing car,🚓 police car,🚑 ambulance,🚒 fire engine,🚐 minibus,🚚 delivery truck,🚛 articulated lorry,🚜 tractor,🛴 kick scooter,🚲 bicycle,🛵 motor scooter,🏍️ motorcycle,🚨 police light,🚔 oncoming police car,🚍 oncoming bus,🚘 oncoming automobile,🚖 oncoming taxi,🚡 aerial tramway,🚠 mountain cableway,🚟 suspension railway,🚃 railway car,🚋 tram car,🚝 monorail,🚄 high speed train,🚅 bullet train,🚈 light rail,🚂 locomotive,🚆 train,🚇 metro,🚊 tram,🚉 station,✈️ airplane,🛫 airplane departure,🛬 airplane arrival,🚀 rocket launch,🛸 flying saucer,🚁 helicopter,⛵ sailboat,🚤 speedboat,🛳️ passenger ship,⛴️ ferry,🚢 ship,⚓ anchor,⛽ fuel pump,🚧 construction,🚦 vertical traffic light,🚥 horizontal traffic light,🗺️ world map,🗿 moai,🗽 statue of liberty,🗼 tokyo tower,🏰 castle,🏯 japanese castle,🏟️ stadium,🎡 ferris wheel,🎢 roller coaster,🎠 carousel horse,⛲ fountain,⛱️ umbrella on ground,🏖️ beach with umbrella,🏝️ desert island,🏜️ desert,🌋 volcano,⛰️ mountain,🏔️ snow capped mountain,🗻 mount fuji,🏕️ camping,⛺ tent,🏠 house,🏡 house with garden,🏘️ houses,🏗️ building construction,🏢 office building,🏬 department store,🏣 japanese post office,🏤 post office,🏥 hospital,🏦 bank,🏨 hotel,🏪 convenience store,🏫 school,🏛️ classical building,⛪ church,🕌 mosque,🕍 synagogue,🛕 hindu temple,🌁 foggy,🌃 night with stars,🏙️ cityscape,🌄 sunrise over mountains,🌅 sunrise,🌆 cityscape at dusk,🌇 sunset,🌉 bridge at night,🎑 moon viewing ceremony,🏞️ national park,🌐 globe with meridians",
  objects:
    "⌚ watch,📱 mobile phone,💻 laptop,⌨️ keyboard,🖥️ desktop computer,🖨️ printer,🖱️ computer mouse,💽 computer disk,💾 floppy disk save,💿 optical disk,📀 dvd,📷 camera,📸 camera with flash,📹 video camera,🎥 movie camera,📞 telephone receiver,☎️ telephone,📟 pager,📠 fax machine,📺 television,📻 radio,🎙️ studio microphone,⏱️ stopwatch,⏲️ timer clock,⏰ alarm clock,🕰️ mantelpiece clock,⌛ hourglass done,⏳ hourglass not done,📡 satellite antenna,🔋 battery,🔌 electric plug,💡 light bulb idea,🔦 flashlight,🕯️ candle,🧯 fire extinguisher,💸 money with wings,💵 dollar banknote,💴 yen banknote,💶 euro banknote,💷 pound banknote,💰 money bag,💳 credit card,💎 gem stone,⚖️ balance scale,🧰 toolbox,🔧 wrench,🔨 hammer,⚒️ hammer and pick,🛠️ hammer and wrench,🔩 nut and bolt,⚙️ gear settings,🧱 brick,⛓️ chains,🧲 magnet,🔫 water pistol,💣 bomb,🔪 kitchen knife,🗡️ dagger,🛡️ shield,🔮 crystal ball,🧿 nazar amulet,💈 barber pole,🔭 telescope,🔬 microscope,🩺 stethoscope,💊 pill,💉 syringe,🧬 dna,🧪 test tube,🌡️ thermometer,🧹 broom,🧺 basket,🧻 roll of paper,🚽 toilet,🚿 shower,🛁 bathtub,🧼 soap,🔑 key,🗝️ old key,🚪 door,🛋️ couch and lamp,🛏️ bed,🧸 teddy bear,🖼️ framed picture,🛍️ shopping bags,🛒 shopping cart,✉️ envelope,📩 envelope with arrow,📨 incoming envelope,📧 e-mail email,💌 love letter,📥 inbox tray,📤 outbox tray,📦 package box,🏷️ label tag,📪 closed mailbox,📫 mailbox with flag,📬 open mailbox with mail,📮 postbox,📜 scroll,📃 page with curl,📄 page facing up document,📑 bookmark tabs,📊 bar chart,📈 chart increasing,📉 chart decreasing,🗒️ spiral notepad,🗓️ spiral calendar,📆 tear off calendar,📅 calendar date,🗑️ wastebasket trash,📇 card index,🗃️ card file box,🗳️ ballot box,🗄️ file cabinet,📋 clipboard,📁 file folder,📂 open file folder,🗂️ card index dividers,🗞️ rolled up newspaper,📰 newspaper,📓 notebook,📔 notebook decorative cover,📒 ledger,📕 closed book,📗 green book,📘 blue book,📙 orange book,📚 books,📖 open book,🔖 bookmark,🔗 link,📎 paperclip attachment,🖇️ linked paperclips,📐 triangular ruler,📏 straight ruler,📌 pushpin pin,📍 round pushpin location,✂️ scissors,🖊️ pen,🖋️ fountain pen,✒️ black nib,🖌️ paintbrush,🖍️ crayon,📝 memo note,✏️ pencil,🔍 magnifying glass search,🔎 magnifying glass tilted right,🔏 locked with pen,🔐 locked with key,🔒 locked,🔓 unlocked",
  symbols:
    "❤️ red heart love,🧡 orange heart,💛 yellow heart,💚 green heart,💙 blue heart,💜 purple heart,🖤 black heart,🤍 white heart,🤎 brown heart,💔 broken heart,❣️ heart exclamation,💕 two hearts,💞 revolving hearts,💓 beating heart,💗 growing heart,💖 sparkling heart,💘 heart with arrow,💝 heart with ribbon,💟 heart decoration,☮️ peace symbol,✝️ latin cross,☪️ star and crescent,🕉️ om,☸️ wheel of dharma,✡️ star of david,☯️ yin yang,♈ aries,♉ taurus,♊ gemini,♋ cancer,♌ leo,♍ virgo,♎ libra,♏ scorpio,♐ sagittarius,♑ capricorn,♒ aquarius,♓ pisces,🆔 id button,⚛️ atom symbol,🈶 japanese not free of charge button,☢️ radioactive,☣️ biohazard,📴 mobile phone off,📳 vibration mode,🆚 vs button,💮 white flower,🉐 japanese bargain button,㊙️ japanese secret button,㊗️ japanese congratulations button,🅰️ a button,🅱️ b button,🆎 ab button,🆑 cl button,🅾️ o button,🆘 sos button,❌ cross mark,⭕ hollow red circle,🛑 stop sign,⛔ no entry,📛 name badge,🚫 prohibited,💯 hundred points,💢 anger symbol,♨️ hot springs,🚷 no pedestrians,🚯 no littering,🚳 no bicycles,🚱 non potable water,🔞 no one under eighteen,📵 no mobile phones,🚭 no smoking,❗ exclamation mark,❕ white exclamation mark,❓ question mark,❔ white question mark,‼️ double exclamation mark,⁉️ exclamation question mark,🔅 dim button,🔆 bright button,〽️ part alternation mark,⚠️ warning,🚸 children crossing,🔱 trident emblem,⚜️ fleur de lis,🔰 japanese beginner symbol,♻️ recycling symbol,✅ check mark button done,🈯 japanese reserved button,💹 chart increasing with yen,❇️ sparkle,✳️ eight spoked asterisk,❎ cross mark button,💠 diamond with a dot,Ⓜ️ circled m,🌀 cyclone,💤 zzz sleep,🏧 atm sign,🚾 water closet,♿ wheelchair symbol,🅿️ p button parking,🚹 mens room,🚺 womens room,🚼 baby symbol,🚻 restroom,🚮 litter in bin sign,🎦 cinema,📶 antenna bars,🈁 japanese here button,🔣 input symbols,ℹ️ information,🔤 input latin letters,🔡 input latin lowercase,🔠 input latin uppercase,🆖 ng button,🆗 ok button,🆙 up button,🆒 cool button,🆕 new button,🆓 free button,0️⃣ keycap 0 zero,1️⃣ keycap 1 one,2️⃣ keycap 2 two,3️⃣ keycap 3 three,4️⃣ keycap 4 four,5️⃣ keycap 5 five,6️⃣ keycap 6 six,7️⃣ keycap 7 seven,8️⃣ keycap 8 eight,9️⃣ keycap 9 nine,🔟 keycap 10 ten,🔢 input numbers,#️⃣ keycap number sign hash,*️⃣ keycap asterisk,▶️ play button,⏸️ pause button,⏯️ play or pause button,⏹️ stop button,⏺️ record button,⏭️ next track button,⏮️ last track button,⏩ fast forward button,⏪ fast reverse button,🔀 shuffle tracks button,🔁 repeat button,🔂 repeat single button,◀️ reverse button,🔼 upwards button,🔽 downwards button,➡️ right arrow,⬅️ left arrow,⬆️ up arrow,⬇️ down arrow,↗️ up right arrow,↘️ down right arrow,↙️ down left arrow,↖️ up left arrow,↕️ up down arrow,↔️ left right arrow,🔄 counterclockwise arrows button,↪️ left arrow curving right,↩️ right arrow curving left,➕ plus,➖ minus,➗ divide,✖️ multiply,♾️ infinity,💲 heavy dollar sign,💱 currency exchange,™️ trade mark,©️ copyright,®️ registered,〰️ wavy dash,➰ curly loop,✔️ check mark,☑️ check box with check,🔘 radio button,🔴 red circle,🟠 orange circle,🟡 yellow circle,🟢 green circle,🔵 blue circle,🟣 purple circle,⚫ black circle,⚪ white circle,🟥 red square,🟧 orange square,🟨 yellow square,🟩 green square,🟦 blue square,🟪 purple square,⬛ black large square,⬜ white large square,🔶 large orange diamond,🔷 large blue diamond,🔺 red triangle pointed up,🔻 red triangle pointed down,💭 thought balloon,💬 speech balloon,🗯️ right anger bubble,🔔 bell,🔕 bell with slash,🏁 chequered flag,🚩 triangular flag,🏳️ white flag,🏴 black flag",
};

export const EMOJI_CATEGORIES: EmojiCategory[] = ["smileys", "people", "nature", "food", "activities", "travel", "objects", "symbols"];

/** The whole list, in category order. */
export const EMOJI: Emoji[] = EMOJI_CATEGORIES.flatMap((cat) =>
  RAW[cat].split(",").map((entry) => {
    const i = entry.indexOf(" ");
    return { char: entry.slice(0, i), name: entry.slice(i + 1).trim(), cat };
  }),
);

/** Emoji whose name contains every word of the query (word starts rank first); an empty query gives nothing. */
export function searchEmoji(query: string, list: Emoji[] = EMOJI, limit = 120): Emoji[] {
  const words = query.toLowerCase().trim().split(/\s+/).filter(Boolean);
  if (words.length === 0) return [];
  const scored: { e: Emoji; score: number; i: number }[] = [];
  list.forEach((e, i) => {
    if (e.char === query.trim()) { scored.push({ e, score: -1, i }); return; }
    if (!words.every((w) => e.name.includes(w))) return;
    const startsWord = words.every((w) => e.name.startsWith(w) || e.name.includes(` ${w}`));
    scored.push({ e, score: e.name.startsWith(words[0]!) ? 0 : startsWord ? 1 : 2, i });
  });
  return scored.sort((a, b) => a.score - b.score || a.i - b.i).slice(0, limit).map((s) => s.e);
}

export const RECENT_KEY = "bishnoi.recentEmoji";
export const RECENT_MAX = 24;

/** The recently used list with `emoji` moved to the front, without duplicates, capped at `max`. */
export function pushRecent(recent: string[], emoji: string, max = RECENT_MAX): string[] {
  return [emoji, ...recent.filter((e) => e !== emoji)].slice(0, max);
}

/** Parses the stored list, tolerating anything malformed. */
export function parseRecent(raw: string | null): string[] {
  if (!raw) return [];
  try {
    const v: unknown = JSON.parse(raw);
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string" && x.length > 0 && x.length <= 16).slice(0, RECENT_MAX) : [];
  } catch { return []; }
}

export function readRecent(): string[] {
  try { return parseRecent(localStorage.getItem(RECENT_KEY)); } catch { return []; }
}

export function rememberRecent(emoji: string): string[] {
  const next = pushRecent(readRecent(), emoji);
  try { localStorage.setItem(RECENT_KEY, JSON.stringify(next)); } catch { /* storage unavailable */ }
  return next;
}

/** Grid keyboard movement: the next index for an arrow key in a grid `cols` wide with `count` cells. */
export function moveInGrid(index: number, key: string, cols: number, count: number): number {
  if (count === 0) return -1;
  const i = Math.max(0, Math.min(index, count - 1));
  switch (key) {
    case "ArrowRight": return Math.min(count - 1, i + 1);
    case "ArrowLeft": return Math.max(0, i - 1);
    case "ArrowDown": return i + cols < count ? i + cols : i;
    case "ArrowUp": return i - cols >= 0 ? i - cols : i;
    case "Home": return 0;
    case "End": return count - 1;
    default: return i;
  }
}

/**
 * Galaxus category of the NER articles that are not clothes or shoes (phone cases, glasses, helmets, bike parts, food…).
 * They all used to leave as "Sneakers". Rule of 30.12.2026: an article is never taken out because its category was
 * wrong, it gets the right one. Whether Galaxus accepts an offer for it stays the business of assortmentPolicy.ts.
 *
 * Paths are the official ones (Producttypes.xlsx, partner documentation). First match wins: the narrow words come first.
 */
const BIKE = "Sport > Bike";
const PARTS = `${BIKE} > Veloteile`;
const CAMP = "Sport > Outdoor > Camping";
const PHONE = "IT + Multimedia > Smartphones + Tablets";
const BAGS = "Mode > Taschen + Gepäck";
const HEALTH = "Beauty + Gesundheit > Gesundheit";
const FOOD = "Supermarkt > Lebensmittel > Sportnahrung";
const CLIMB = "Sport > Weitere Sportarten > Klettern";
const JEWELLERY = "Mode > Alles in Mode > Uhren + Schmuck > Schmuck";

/** Food makers: whatever the title says, it is eaten or drunk (bottles are caught before). */
const FOOD_BRANDS =
  /^(226ers|decathlon nutrition|overstims|powerbar|t[āa] energy|goldnutrition|meltonic|baouw|santa madre|n[äa]ak|apurna|nduranz|chimpanzee|isostar|styrkr|precision fuel & hydration|andros sport|maurten|gu|clif bar|pillar|hydratis|hydrascore|neversecond|high5|science in sport|sis|enervit|tailwind|nutrixxion|sponser|winforce|squeezy|mulebar|voyager|firepot|mx3)$/i;

const RULES: Array<[string, RegExp]> = [
  // What the article is, whatever it is shaped like ("Steering wheel keychain", "RFID passport wallet")
  ["Mode > Damen > Accessoires > Schlüsselanhänger", /\b(?:key ?(?:chains?|rings?|holders?|fobs?|cords?|cases?|organi[sz]er)|porte-?cl[ée]s?|schlüsselanhänger|schlüsselband|lanyards?)\b|^orbitkey\b/i],
  ["Mode > Alles in Mode > Accessoires > Portemonnaie", /\b(?:wallets?|purses?|card ?(?:holders?|cases?|wallet)|money ?(?:clips?|belts?)|portemonnaies?|portefeuilles?|geldbörsen?|billfold|porte-?(?:cartes|monnaie))\b/i],
  [`${BAGS} > Necessaire`, /\b(?:toilet(?:ry)?|wash|cosmetic|make-?up|vanity) ?(?:bags?|kits?|cases?|pouch(?:es)?)\b|\bneceser\b|\bkulturbeutel\b|\btrousses? de toilette\b|\bbeauty ?case\b|\bdopp\b|\bn[ée]cessaire\b/i],
  ["IT + Multimedia > Wearables > Smartwatch", /^montres? (?:gps|connect)/i],
  // Phones, tablets, office
  [`${PHONE} > Tablet + eReader > Tablet Zubehör > Tablet Hülle`, /\b(ipad|galaxy tab|tablet|kindle|ebook|e-?reader)\b.*\b(case|cover|sleeve)\b/i],
  [`${PHONE} > Smartphone Zubehör > Smartphone Schutz > Smartphone Schutzfolie`, /\bscreen protectors?\b|\btempered glass\b|\bcamera (?:lens )?protector\b/i],
  ["Büro + Schreibwaren > Malen + Zeichnen > Etui", /\b(?:pencil|school) ?(?:cases?|holders?|box|pouch)\b|\bcarry ?all\b/i],
  [`${PHONE} > Smartphone Zubehör > Smartphone Schutz > Smartphone Hülle`, /\b(?:phone|iphone|smartphone|samsung|galaxy|xiaomi|redmi|huawei|oppo|vivo|realme|pixel|oneplus|motorola|honor|magsafe)\b.*(?:\b(?:case|cover|standing|bumper|shell|sleeve|wallet)\b|$)|^coque .*(?:t[ée]l[ée]phone|iphone|magn[ée]ti)|\bphone (?:case|cover)\b/i],
  ["Büro + Schreibwaren > Malen + Zeichnen > Etui", /^(?:safta|milan|gabol|eastpak|oxford hamelin)\b.*\bcase\b/i],

  // Eyes
  [`${HEALTH} > Optik > Lesebrille`, /\b(?:reading glasses|lesebrillen?|lunettes de lecture)\b/i],
  [`${HEALTH} > Optik > Computerbrille`, /\bblue ?light\b|\bcomputer glasses\b/i],
  ["Mode > Damen > Accessoires > Brillen Zubehör", /\b(?:glasses (?:frames?|nose bridge|strap|case|cord|holder|retainer|cleaner|chain)|nose ?(?:bridge|pads?)|(?:sun)?glasses (?:strap|pin|case)|spectacle|optical|brillenband|cordon (?:de |pour )?lunettes)\b/i],
  ["Sport > Wassersport > Schwimmen > Schwimmbrille", /\b(?:lunettes?|masques?) de natation\b|\bswim(?:ming)? ?goggles?\b|\bschwimmbrillen?\b|\barena\b.*\bcobra\b/i],
  ["Sport > Wassersport > Tauchen + Schnorcheln > Taucherbrille", /\b(?:diving|snorkel(?:ing)?|spearfishing) ?masks?\b|\bmasques? (?:de )?plong[ée]e\b/i],
  ["Sport > Wintersport > Wintersport Schutzausrüstung > Skibrille Zubehör", /\b(?:tear[- ]?offs?|roll[- ]?offs?|goggles?.*\blens(?:es)?|[ée]crans? .*masques?|masques?.*\b[ée]crans?)\b/i],
  ["Sport > Wintersport > Wintersport Schutzausrüstung > Skibrille", /\b(?:ski ?goggles?|skibrillen?|snow ?goggles?|goggles?|masques? (?:de )?ski|masques? (?!de protection|hygi|chirurg))\b(?!.*\bface mask\b)/i],
  ["Mode > Damen > Accessoires > Brillen Zubehör", /\b(?:replacement|spare|photochromic|smoke|prizm\w*) .*\blens(?:es)?\b|\blens(?:es)?$|\bverres? de rechange\b/i],
  ["Mode > Damen > Accessoires > Brillen Zubehör", /\bglasses\b|\b\d{2}[-/ ]\d{2}[-/ ]\d{3}\b|\bframes?$/i],

  // Masks, supports, care
  [`${HEALTH} > Hygieneartikel > Mundschutz`, /\b(?:face|protective|hygien\w*|dust|sport) ?masks?\b|\bmasques? (?:de protection|hygi[ée]nique|chirurgical|anti)|\bmask\b/i],
  [`Sport > Ballsport > Fussball > Schienbeinschoner`, /\bshin ?(?:guards?|pads?)\b|\bschienbein(?:schoner|schützer)n?\b|\bprot[èe]ges?-?tibias?\b(?!.*genou)/i],
  [`${HEALTH} > Sanität + Sportverletzungen > Bandage`, /\b(?:vulkan|bauerfeind|entorch|mcdavid|orliman|zamst|thuasne|compressport|medi)\b.*\b(?:support|brace|sleeves?|bandages?|knieschoner|strap|wristband)\b|\b(?:ankle|knee|elbow|wrist|back|lumbar|thigh|calf|patella|shoulder|elastic|epicondylitis|hernia) (?:support|brace|bandage|strap)\b|\b(?:lumbar|wrist|ankle|knee) \w+ (?:support|brace)\b|\w*bandagen?\b|\bchevill.res?\b|\b(?:manchon|bande) de compression\b|\bchevill[èe]re\b|\battelle\b/i],
  [`${HEALTH} > Sanität + Sportverletzungen > Kinesio Tape`, /\b(?:kinesio\w*|k-?tape|sports? tape|taping)\b/i],
  [`${HEALTH} > Sanität + Sportverletzungen > Erste Hilfe Set`, /\bfirst[- ]aid\b|\bpremiers secours\b|\berste[- ]hilfe\b/i],
  [`${HEALTH} > Massage > Faszienball + Faszienrolle`, /\brouleau\b.*\b(?:mousse|trigger|nano)\b|\b(?:foam|massage) (?:roller|ball)\b|\bfaszien/i],
  [`${BIKE} > Protektoren`, /\b(?:genouill[èe]res?|coudi[èe]res?|dorsale|gilets? de protection|protections? (?:dorsale|genou|coude|poitrine)|(?:knee|elbow|back|chest|body|hip) ?(?:&? ?shin ?)?(?:guards?|pads?|protectors?|protections?)|(?:knie|ellbogen)(?:schoner|schützer)|neck brace|upper body protection|protective vest)\b/i],

  // Helmets and what goes with them
  [`${BIKE} > Veloausrüstung > Velohelm Zubehör`, /\bhelmet ?(?:covers?|pads?|visors?|bag|liner|light|mount|cheek|spare)\b|\b(?:mousses?|visi[èe]re|coussinets?|garniture|jugulaire|housse)\b.*\bcasques?\b|\bcheek pads?\b|\bvisors?$|^visi[èe]re\b/i],
  ["Sport > Wintersport > Wintersport Schutzausrüstung > Skihelm", /\bcasques? (?:de )?ski\b|\bski ?helm\w*\b|\bsnow(?:board)? helmet\b/i],
  [`${CLIMB} > Kletterhelm`, /\bcasques? (?:d['’ ]?)?(?:escalade|alpinisme)\b|\bcasque\b.*\b(?:petzl|black diamond|simond|mammut|camp|edelrid|grivel)\b|\bclimbing helmet\b/i],
  [`${BIKE} > Veloausrüstung > Velohelm`, /^(?:kask|lazer|met|giro|poc|abus|smith|uvex|bell|limar|rudy project|hjc|ekoi|catlike)\b.*\(\d{2} ?- ?\d{2} ?cm\)/i],
  ["Sport > Weitere Sportarten > Reitsport > Reitbekleidung > Reithelm", /\breithelm\w*\b|\briding helmet\b/i],
  ["Baumarkt + Garten > Fahrzeug > Motorradausrüstung > Motorradbekleidung > Motorradhelm", /\bmoto(?:rcycle|cross|rrad)?\b.*\bhelme?t?s?\b|\bcasque moto\b/i],
  [`${BIKE} > Veloausrüstung > Velohelm`, /^casques?\b(?! (?:audio|casquette|d.ecoute))|\bhelmets?\b|\b(?:fahrrad|velo|rad|mtb)helme?\b/i],

  // Bags on a bike, racks
  [`${BIKE} > Transport > Gepäckträger`, /\b(?:pannier|bike|bicycle|rear|front|luggage) ?racks?$|\bporte[- ]?bagages?\b(?!.*\bsac)|\bracks?$/i],
  [`${BIKE} > Transport > Velogepäck Zubehör`, /\b(?:rack|pannier|basket|bag|mik|klickfix|racktime)\b.*\b(?:adapt[eo]rs?|mount(?:ing)?|plate|hooks?|fix(?:ing|ation)|extender|bridge|lock|rail|attachments?|accessor\w*)\b|^klickfix\b.*\b(?:hook|arceau|adapt\w*|support)\b|\bbungee straps?\b|\bcarrier straps?\b|\btendeurs?\b/i],
  [`${BIKE} > Transport > Velokorb`, /\bbaskets?\b|\bpaniers?\b/i],
  [`${BIKE} > Transport > Velotasche`, /\bpanniers?\b|\bsacoches?\b|\b(?:handlebar|saddle|frame|top ?tube|bike|fork|trunk|rack) ?(?:bags?|packs?|rolls?)\b|\bsacs? (?:de |à |pour )?(?:cadre|selle|guidon|porte-?bagages?|v[ée]lo|top tube)\b|\b(?:fahrrad|lenker|sattel|gepäckträger)tasche\b/i],
  [`${BIKE} > Transport > Veloträger Zubehör`, /\b(?:velo(?:space|compact|board)|porte-?v[ée]los?|euroride)\b/i],
  [`${BIKE} > Transport > Velokindersitz`, /\bsi[èe]ge enfant\b|\bporte-?b[ée]b[ée]\b|\bthule (?:yepp|ride along)\b|\bchild (?:bike )?seat\b|\bbaby seat\b/i],
  [`${BIKE} > Transport > Veloanhänger`, /\bremorque\b/i],

  [`${BIKE} > Velowerkstatt > Veloreinigung + Velopflege`, /\b(?:prot[ée]ct\w*|protections?|stickers?|film)\b.*\b(?:cadres?|cintres?|bases)\b|\bkits? de protection\b|\bskin armor\b|\bframe ?(?:protect\w*|guards?|stickers?)\b|\b(?:d[ée]graissant|nettoyant|lubrifiant|graisse|huile|lube|degreaser|chain cleaner|bike cleaner|bike wash)\b|\b(?:slicy|all mountain style|monkey's sauce)\b/i],
  // Drinking
  [`${PARTS} > Flaschenhalter`, /\bporte[- ]?(?:bidons?|gourdes?|bouteilles?)\b|\bbottle ?cages?\b|\bbot(?:tle|lle) ?holders?\b/i],
  ["Sport > Outdoor > Wandern > Trinkflasche Zubehör", /\b(?:bouchon|cap|nozzle|valve|straw|lid|brosse|kit de nettoyage)\b.*\b(?:bidons?|bottles?|gourdes?)\b|\b(?:bidons?|bottle|gourde) (?:cap|lid|cover|brush)\b/i],
  ["Sport > Outdoor > Wandern > Rucksack Zubehör", /\b(?:poche (?:à|a) eau|reservoirs?|bladders?|hydration (?:system|kit|sleeve))\b|\b(?:rain|bag|backpack|rucksack) ?covers?\b|\braincovers?\b|\bhousse (?:de )?pluie\b|\bregenhüllen?\b|\b(?:chest|sternum|shoulder|hip|waist|compression|attachment|load) ?(?:straps?|belts?|pads?)\b/i],
  ["Baby + Eltern > Babyernährung > Babynahrungszubereitung > Babyflasche", /\bbaby bottle\b|\bbiberon\b/i],
  [`${BIKE} > Velowerkstatt > Velowerkzeuge > Velowerkzeug`, /\btool ?(?:bottles?|cans?|box|capsule|kit|roll)\b|\bbidon (?:porte-?outils?|à outils)\b/i],
  ["Sport > Outdoor > Wandern > Trinkflasche + Thermosflasche", /\b(?:bidons?|gourdes?|bouteilles?|flasques?|thermos|tumblers?|mugs?|trinkflaschen?|isolierflasche)\b|\b(?:water|drink(?:ing)?|thermo|insulated|soft|sports?|stainless|vacuum)?\s?(?:bottles?|flasks?)\b/i],

  // Locks, lights, tools, parts
  [`${BIKE} > Veloausrüstung > Veloschloss`, /\bantivols?\b|\b(?:bike|cable|chain|frame|folding|u-?|padlock|d-?|ring|disc|combination|pro) ?locks?\b|\bpadlocks?\b|\bcadenas\b|\bverrou\b|\b(?:abus|trelock|hiplok|kryptonite|axa|onguard|litelok)\b/i],
  [`Sport > Outdoor > Lampen + Leuchten > Stirnlampe Zubehör`, /\bbatterie\b.*\b(?:frontale|headlamp)\b/i],
  [`Sport > Outdoor > Lampen + Leuchten > Stirnlampe`, /\b(?:lampes?|torches?) frontales?\b|\bhead ?(?:lamps?|torch(?:es)?|lights?)\b|\bstirnlampen?\b|\bfrontale\b/i],
  [`${BIKE} > Veloausrüstung > Velolicht Zubehör`, /\b(?:support|fixation|mount|bracket)\b.*\b(?:lampes?|[ée]clairage|lights?)\b|\br[ée]flecteurs?\b|\breflectors?\b/i],
  [`Sport > Outdoor > Camping > Zelt Zubehör`, /\b(?:sardines?|piquets?|tent (?:pegs?|poles?|footprint|stakes?)|footprint|tapis de sol|arceaux?)\b/i],
  [`Sport > Outdoor > Lampen + Leuchten > Campinglampe`, /\blanternes?\b|\blanterns?\b|\bcamping (?:light|lamp)\b/i],
  [`${BIKE} > Veloausrüstung > Velolicht`, /\b[ée]clairages?\b|\bfeux?\b (?:avant|arri[èe]re)|\b(?:front|rear|bike|tail) ?lights?\b|(?<!layers |pouch |incident |ultra )\blights?(?: set)?$|\blampes?\b|\bphares?\b|\brücklicht\b/i],
  [`${BIKE} > Velowerkstatt > Velopumpe Zubehör`, /\b(?:pump|pompe)\b.*\b(?:nozzle|head|hose|adapt\w*|embout|raccord|manom[èe]tre)\b|\bnozzle$|\bcartouches? (?:de )?co2\b|\bco2\b/i],
  [`${BIKE} > Velowerkstatt > Velopumpe`, /\bpompes?\b|\bpumps?\b/i],
  [`${PARTS} > Veloschaltung + Veloantrieb > Schuhplatten`, /\bcleats?\b|\bcales? (?:de |pour )?(?:p[ée]dales?|chaussures?|shimano|look|spd)|^(?:paire de |jeu de )?cales\b/i],
  [`${BIKE} > Veloschuhe + Zubehör > Veloschuhe Zubehör`, /\bclosures?\b|\btoe inserts?\b|\bbuckles?\b.*\b(?:shoe|sidi|boot)\b|\bboa\b|\binstep\b|\bshoe (?:straps?|buckles?|parts?|heel|protector|cover)\b|\btoe ?(?:caps?|cover)\b/i],
  [`${PARTS} > Veloschaltung + Veloantrieb > Velopedale`, /\bp[ée]dales?\b|\bpedals?\b|\btoe clips?\b|\bcale-?pieds?\b/i],
  [`${PARTS} > Veloschaltung + Veloantrieb > Velokette`, /\bcha[îi]nes?\b(?! (?:de lunettes|porte))|\bbike chain\b/i],
  [`${PARTS} > Veloschaltung + Veloantrieb > Velokassette`, /\bcassettes?\b|\bpignons?\b|\bsprockets?\b/i],
  [`${PARTS} > Veloschaltung + Veloantrieb > Kettenblatt`, /\bplateaux?\b|\bchainrings?\b/i],
  [`${PARTS} > Veloschaltung + Veloantrieb > Zubehör Schaltung + Antrieb`, /\bd[ée]railleurs?\b|\bpatte\b|\bteeth and screw\b|\bbo[îi]tiers? de p[ée]dalier\b/i],
  [`${PARTS} > Velobremsen > Bremsbeläge`, /\bplaquettes?\b|\bpatins? de freins?\b|\bbrake pads?\b/i],
  [`${PARTS} > Velobremsen > Bremsscheibe`, /\bdisques? de freins?\b|\brotors?\b/i],
  [`${PARTS} > Velobremsen > Zubehör Velobremsen`, /\bfreins?\b|\bbrakes?\b|\b[ée]triers?\b/i],
  [`${PARTS} > Veloräder + Veloschläuche > Veloreifen Zubehör`, /\b(?:pr[ée]ventif|tubeless (?:kit|valves?|repair|sealant)|rustines?|patch kit|liquid patch|d[ée]monte-?pneus?|tire levers?|valves?)\b/i],
  [`${PARTS} > Veloräder + Veloschläuche > Veloreifen`, /\bpneus?\b|\bbike tyres?\b|\btires?$|\btyres?$|\bboyaux?\b/i],
  [`${PARTS} > Veloräder + Veloschläuche > Veloschlauch`, /\bchambres? [àa] air\b|\binner tubes?\b/i],
  [`${PARTS} > Veloräder + Veloschläuche > Schutzblech`, /\bgardes?[- ]?boues?\b|\bmudguards?\b|\bfenders?\b|\bschutzblech\w*\b/i],
  [`${PARTS} > Veloräder + Veloschläuche > Velorad Zubehör`, /\b(?:roues?|wheels?(?! sporttasche)|moyeux?|hub|rayons?|spokes?|jantes?)\b/i],
  [`${PARTS} > Velolenkung > Veloglocke`, /\bsonnettes?\b|\b(?:bike|bicycle)? ?bells?$/i],
  [`${PARTS} > Velolenkung > Lenkerband`, /\bruban (?:de )?(?:cintre|guidon)\b|\bguidoline\b|\bhandlebar tape\b|\bbar tape\b/i],
  [`${PARTS} > Velolenkung > Velogriff`, /\bpoign[ée]es?\b|\bgrips?$/i],
  [`${PARTS} > Velolenkung > Vorbau`, /\bpotences?\b|\bstems?$/i],
  [`${PARTS} > Velolenkung > Lenker`, /\bguidons?\b|\bcintres?\b|\bhandlebars?$/i],
  [`${PARTS} > Velolenkung > Zubehör Velolenkung`, /\br[ée]troviseurs?\b|\b(?:bike|handlebar) ?mirrors?\b|\bstabbybar\b|\bbar ends?\b|\bspacers?\b|\bentretoises?\b/i],
  [`${PARTS} > Sattel + Zubehör > Velosattel Zubehör`, /\b(?:housse|couvre|cover|chariot|collier|clamp)\b.*\bselle\b|\bsaddle ?(?:covers?|clamps?|pads?)\b/i],
  [`${PARTS} > Sattel + Zubehör > Sattelstütze`, /\btiges? de selle\b|\bseat ?posts?\b/i],
  [`${PARTS} > Sattel + Zubehör > Velosattel`, /\bselles?\b|\bsaddles?$/i],
  [`${PARTS} > Velorahmen`, /\b(?:frame|cadre|velorahmen)\b(?!.*\bprotect)(?!.*\bstrap)/i],
  [`${BIKE} > Velowerkstatt > Velowerkzeuge > Velofaltwerkzeug`, /\bmulti-?(?:outils?|tools?)\b/i],
  [`${BIKE} > Velowerkstatt > Velowerkzeuge > Velowerkzeug`, /\boutils?\b|\btools?$|\bcl[ée]s? (?:allen|torx|dynamo\w*|[àa] )|\bextracteur\b/i],
  [`${BIKE} > Heimtraining + Navigation > Velocomputer Zubehör`, /\b(?:support|mount|fixation|housse|case|coque)\b.*\b(?:compteurs?|garmin|wahoo|gps|computer)\b|\bcapteurs?\b|\bheart rate\b|\bcardiaque\b|\b(?:cadence|speed|power) sensor\b/i],
  [`${BIKE} > Heimtraining + Navigation > Velocomputer`, /\bcompteurs?\b|\bbike computer\b|\bcyclocomputer\b/i],
  [`${BIKE} > Heimtraining + Navigation > Hometrainer`, /\bhome ?trainers?\b/i],

  // Outdoor
  [`${CAMP} > Schlafsack Zubehör`, /\b(?:sleeping bag|sac(?: de couchage)?|travel) ?(?:liners?|sheet)\b|\bdraps? (?:de )?sac\b|\binlett?\b/i],
  [`${CAMP} > Schlafsack`, /\bsacs? de couchage\b|\bsleeping ?bags?\b|\bschlafsack\b/i],
  [`${CAMP} > Isomatte`, /\bmatelas\b|\bsleeping ?(?:mats?|pads?)\b|\bisomatten?\b/i],
  [`${BAGS} > Reisezubehör`, /\b(?:travel|neck|inflatable|camping|air|down) ?(?:-core )?.*\bpillows?\b|\boreillers?\b|\bluggage (?:tags?|straps?|scale)\b|\bpassport\b|\bpacking ?(?:cubes?|sets?)\b|\btravel (?:sets?|pouch|kit)\b|\bsleep mask\b|\btsa\b/i],
  [`${CAMP} > Zelt`, /\btentes?\b|\btents?$|\btarps?\b|\bbiwak\w*\b/i],
  [`${CAMP} > Campingkocher`, /\br[ée]chauds?\b|\bstoves?\b/i],
  [`${CAMP} > Gaskartusche`, /\bcartouches? (?:de )?gaz\b|\bgas cartridge\b/i],
  [`${CAMP} > Campinggeschirr`, /\b(?:assiettes?|casseroles?|popote|gamelle|couverts?|cutlery|plates?|bowls?|spork|cuill[èe]re|kettle|pots?|bols?|tasses?)\b/i],
  [`${CAMP} > Kühlbox`, /\bcool(?:er|ing)? ?(?:bag|box)\b|\bcoolers?\b|\bcoolerbag\b|\bglaci[èe]res?\b|\bcoolpac\b/i],
  [`${CAMP} > Picknickdecke`, /\bpicnic blanket\b/i],
  [`${CAMP} > Campingmobiliar > Campingstuhl`, /\b(?:folding|foldable|folded|camping) (?:chair|seat|stool)\b|\bfolde?d? seat\b|\bchaises?\b|\bchairs?$|\btabourets?\b/i],
  [`${CAMP} > Campingmobiliar > Wasseraufbereitung`, /\bfiltre [àa] eau\b|\bwater (?:filter|purif\w*)\b|\bpurif\w*\b/i],
  ["Sport > Outdoor > Navigation + Elektronik > Kompass", /\bboussoles?\b|\bcompass(?:es)?\b|\bkompass\b/i],
  ["Sport > Outdoor > Sport Optics > Fernglas", /\bjumelles\b|\bbinoculars?\b|\bfernglas\b/i],
  ["Sport > Outdoor > Outdoorschuhe > Spikes + Grödel", /\btraction\b|\bspikes?\b|\bmicrospikes\b/i],
  ["Sport > Outdoor > Wandern > Wanderstöcke", /\bb[âa]tons?\b|\b(?:trekking|hiking) poles?\b/i],
  [`${CLIMB} > Steigeisen`, /\bcrampons?\b|\bsteigeisen\b/i],
  [`${CLIMB} > Karabiner`, /\bmousquetons?\b|\b(?:carabiners?|karabiner)\b|\bd[ée]gaines?\b/i],
  [`${CLIMB} > Klettergurt`, /\bbaudriers?\b|\bharness(?:es)?\b(?!.*\bdog\b)/i],
  [`${CLIMB} > Kletterseil`, /\bcordes?\b|\bcordelettes?\b|\bclimbing rope\b/i],
  [`${CLIMB} > Zubehör Klettern`, /\b(?:assureurs?|descendeurs?|magn[ée]sie|chalk|piolets?|poulies?|bloqueurs?|longes?|sangles?|broches?|coinceurs?|pitons?|slings? dyneema)\b/i],
  ["Sport > Wintersport > Schneeschuhe", /\bschneeschuhe?\b|\bsnow ?shoes?\b|\braquettes? [àa] neige\b/i],
  ["Sport > Wintersport > Skifahren + Langlauf > Skistöcke", /\bski poles?\b/i],
  ["Sport > Wintersport > Skifahren + Langlauf > Skitasche + Snowboardtasche", /\b(?:ski|snowboard) ?(?:bags?|sleeve)\b/i],

  // Water
  ["Sport > Wassersport > Wassersport Ausrüstung > Neoprenanzug", /\b(?:wetsuits?|neoprene? suits?|combinaisons? n[ée]opr[èe]ne|neoprenanz[uü]g\w*|canyoning)\b/i],
  ["Sport > Wassersport > Wassersport Ausrüstung > Schwimmweste", /\b(?:life|buoyancy|impact) ?(?:jackets?|vests?|aids?)\b|\bgilets? (?:de sauvetage|d['’ ]aide)\b|\bschwimmweste\b/i],
  ["Sport > Wassersport > Schwimmen > Badekappe", /\bbonnets? de (?:bain|natation)\b|\bswim(?:ming)? ?caps?\b|\bbadekappe\b/i],
  ["Sport > Wassersport > Schwimmen > Schwimmausrüstung", /\b(?:pull ?buoy|kickboard|swim ?(?:paddles?|buoy)|plaquettes? de natation|nose ?clip|ear ?plugs?|pince-nez)\b/i],
  ["Sport > Wassersport > Schwimmen > Flossen", /\b(?:palmes|fins)\b/i],

  // Food, scent, home
  ["Beauty + Gesundheit > Duft > Parfum", /\beau de (?:parfum|toilette|cologne)\b|\b(?:parfums?|perfumes?|fragrance|cologne|extrait)\b|^pigmentarium\b/i],
  ["Beauty + Gesundheit > Sonnenpflege > Sonnencreme", /\bsun ?(?:cream|screen|block)\b|\bcr[èe]me solaire\b|\bspf ?\d/i],
  ["Beauty + Gesundheit > Gesichtspflege > Gesichtscreme", /^humanrace\b/i],
  [`${HEALTH} > Sanität + Sportverletzungen > Muskelsalbe + Kühlpad`, /\b(?:cr[èe]me|baume|huile) (?:de massage|chauffant\w*|anti|musculaire)|\bcold ?(?:gel|pack|spray)\b|\bheat (?:gel|cream)\b/i],
  [`${FOOD} > Sportgel + Sportsnacks`, /\bgels?\b.*[ée]nerg|[ée]nerg\S*.*\b(?:gels?|chews|bonbons|gommes)\b|\bbonbons\b|\bp[âa]tes? de fruits?\b|\bgel (?:bio|[ée]nerg)/i],
  [`${FOOD} > Snackriegel`, /\bbarres?\b.*(?:[ée]nerg|prot|c[ée]r[ée]al)|\benergy bars?\b/i],
  [`${FOOD} > Proteinpulver`, /\bprot[ée]ines?\b|\bwhey\b|\bcr[ée]atine\b/i],
  [`${FOOD} > Sportgetränk`, /\bboissons?\b|\bdrink mix\b|\b[ée]lectrolytes?\b|\bisotoni\w+\b|\bpoudre\b/i],
  ["Wohnen > Heimtextilien > Wohntextilien + Teppiche > Decke", /\bblankets?\b|\bthrow\b|\bplaid$|\bcouvertures?\b/i],
  ["Wohnen > Heimtextilien > Wohntextilien + Teppiche > Dekokissen", /\bcushions?\b(?!.*\b(?:tall|crew|sock)\b)/i],
  ["Wohnen > Heimtextilien > Badtextilien > Bademantel", /\bbath ?robes?\b|\bbademantel\b|\bpeignoirs?\b/i],
  [`${BAGS} > Reisehandtuch`, /\b(?:towels?|serviettes?|handt(?:uch|ücher)|badetuch|strandtuch|ponchos?)\b/i],

  // Small leather goods, keys, pins, umbrellas
  ["Mode > Damen > Accessoires > Regenschirm", /\bumbrellas?\b|\bparapluies?\b|\bregenschirm\b/i],
  [`${JEWELLERY.replace("Alles in Mode", "Damen")} > Uhrenbox + Schmuckaufbewahrung`, /\b(?:watch|jewell?ery) (?:box|case|roll)\b/i],
  ["Mode > Damen > Uhren + Schmuck > Schmuck > Anstecknadel", /^jibbitz\b|\bpins?(?: \d+ units?)?$|\bbrooch(?:es)?\b|\btie clips?\b|\bbadges?\b|\banstecker\b/i],
  ["Büro + Schreibwaren > Bürobedarf > Papier + Papierprodukte > Sticker", /\bstickers?\b|\bautocollants?\b|\baufkleber\b|\bpatch(?:es)?$/i],

  // Bags and what protects them
  [`${BAGS} > Tasche`, /\b(?:laptop|notebook|camera|accessor(?:y|ies)|gear|glove|tennis|sport) ?(?:covers?|sleeves?|cases?|boxe?s?|pouch(?:es)?|bags?)\b|\b(?:tac|tool|side|hip|radio|bladder|mag|admin|medic|utility|note ?book|canteen)\b.*\b(?:pouch(?:es)?|pockets?|panel)\b|\bpouch(?:es)?\b|\btotepack\b|\btaschen?\b|\bsporttasche\b|\bwrist office\b/i],
  ["Sport > Ballsport > Fussball > Zubehör Ballsport", /\bkapitänsbinde\b|\bballsack\b|\bball ?(?:bag|net|pump)\b|\bbrassard\b|\b(?:tornetz|turniernetz|courtline|corner flags?|mini hoop|captain)\b/i],
  ["Sport > Ballsport > Golfen > Zubehör Golf", /\bgolf\b/i],
  ["Sport > Running > Zubehör Running", /\brunning belt\b|\bporte-?dossard\b|\brace (?:number|belt)\b|\bceintures? (?:de )?(?:course|running|trail|porte|hydratation)\b/i],
  ["Sport > Weitere Sportarten > Reitsport > Reiterbedarf", /\b(?:harry[´'’]s horse|horze|waldhausen|kerbl|equestrian)\b/i],
  ["Sport > Weitere Sportarten > Angeln > Angelzubehör", /\bfishing\b|\bp[êe]che\b/i],
  ["Sport > Fitness > Fitnesskleingeräte > Zubehör Fitness", /\b(?:resistance band|jump rope|corde [àa] sauter|fitness|yoga block|kettlebell|dumbbells?)\b/i],
  ["Baumarkt + Garten > Fahrzeug > Motorradausrüstung > Motorrad Zubehör", /\baprons?\b|\btermoscud\b|\bscooter\b/i],
  ["Mode > Alles in Mode > Schuhe > Zubehör Schuhe > Schuhpflege", /\b(?:smellwell|collonil|sofsole|shoe (?:clean\w*|care|deo\w*)|cleaning kit|waterproofing|imperm[ée]abilisant|impregna\w*|upper cleaner|wash[- ]?in|nikwax|grangers?)\b|\b(?:waximum|balm proofer|cleaning wipes)\b|\b(?:deoderiser|deodori[sz]er|protector|raider|cleaner)\b.*\bspray$/i],
  ["Mode > Alles in Mode > Schuhe > Zubehör Schuhe > Sohlen", /\b(?:scholl|arch supports?|heel (?:cups?|pads?)|talonnettes?|insoles?|gel activ)\b/i],
  ["IT + Multimedia > Peripherie > Stromversorgung > Ladegeräte > USB Kabel", /\bc[âa]bles? (?:de charge|usb)|\busb[- ]?c?\b.*\b(?:cable|câble)\b|\bcharging cable\b/i],
  ["IT + Multimedia > Peripherie > Stromversorgung > Powerbank", /\bpower ?banks?\b/i],
  ["Wohnen > Deko + Accessoires > Raumduft > Duftkerzen", /\bcandles?\b|^(?:woodwick|yankee candle)\b|\b(?:medium|large|small) jar\b/i],
  ["Sport > Ballsport > Fussball > Fussbälle", /\b(?:flash (?:duro|junior)|spiel|trainings|light|mini)?-?ball\b(?! ?(?:cap|gown|sock))/i],
  ["Beauty + Gesundheit > Körperpflege > Maniküre + Pediküre > Handcreme", /\bhand cream\b/i],
  ["Spielzeug > Figuren + Puppen > Sammelfigur", /\bbe@rbrick\b|\bbearbrick\b/i],
  ["Sport > Ballsport > Volleyball > Volleybälle", /\bvolleyball\b/i],
  ["Sport > Outdoor > Lampen + Leuchten > Stirnlampe Zubehör", /\b(?:batterie|battery)\b/i],
  ["Sport > Outdoor > Wandern > Rucksack Zubehör", /\b(?:logo|ripstop \d|universal|backpack) cover$/i],
  ["Mode > Alles in Mode > Schuhe > Zubehör Schuhe > Schuhpflege", /\b(?:footwear|suede|leather) (?:kit|proofer|pre-?wash|reviver|condition\w*|brush)\b|\b(?:crep protect|jason markk)\b|\bquick wipes\b|\bactive creme\b/i],
  ["Beauty + Gesundheit > Zahnpflege > Handzahnbürste", /\btoothbrush(?:es)?\b/i],
  [`${BIKE} > Veloausrüstung > Veloschloss`, /\block$/i],
  [`${BAGS} > Reisezubehör`, /\bsuitcase (?:cover|tag)\b|\btravel pilow\b|\bsleeping mask\b/i],
  ["Sport > Wassersport > Wassersport Ausrüstung > Wassersack", /\bfolding bucket\b|\bwater (?:bag|sack)\b/i],
  ["Sport > Outdoor > Wandern > Rucksack Zubehör", /\b(?:straps?|steckschnallen?|sr-?buckles?|(?:open )?ladderlock|field repair buckle|zipper pullers?|molle|girth)\b/i],
  ["Mode > Alles in Mode > Schuhe > Zubehör Schuhe > Schnürsenkel", /\bquicklace\b|\blacets?\b|\b(?:shoe ?)?laces?\b/i],
];

/** Official path of a NER article our clothing and shoe rules do not name; null when the title does not say what it is. */
export function nerGearCategoryPath(input: { title?: string | null; brand?: string | null }): string | null {
  const title = String(input.title ?? "")
    .replace(/&amp;/g, "&")
    .replace(/&#x([0-9a-f]+);/gi, (_, hex) => String.fromCodePoint(parseInt(hex, 16)))
    .replace(/\s+/g, " ")
    .trim();
  // "Éclairage", "Chevillère": \b does not see an accented first letter, so the plain spelling is read as well.
  const plain = title.normalize("NFD").replace(/[\u0300-\u036f]/g, "");
  for (const [path, re] of RULES) if (re.test(title) || re.test(plain)) return path;
  if (FOOD_BRANDS.test(String(input.brand ?? "").trim())) return `${FOOD} > Sportgel + Sportsnacks`;
  return null;
}

/** Gear that comes in S, M, L or 54. Other words are a detail of a garment there: "Odlo Active Light", "Carhartt Loose Plaid". */
const GEAR_IN_GARMENT_SIZES = new Set([
  "Bandage", "Protektoren", "Schienbeinschoner", "Velohelm", "Skihelm", "Kletterhelm", "Reithelm", "Motorradhelm", "Velohelm Zubehör", "Neoprenanzug",
  "Schwimmweste", "Bademantel", "Klettergurt", "Schlafsack", "Zubehör Running", "Reisezubehör", "Fussbälle",
  "Tasche", "Velotasche", "Rucksack Zubehör", "Reisehandtuch", "Schutzblech", "Veloanhänger", "Veloglocke", "Flossen",
]);
export function isNerGearInGarmentSize(input: { title?: string | null; brand?: string | null }): boolean {
  if (/^bucketz$/i.test(String(input.brand ?? "").trim())) return false; // "Bucketz Ball Park Sleeveless" is a shirt
  return GEAR_IN_GARMENT_SIZES.has(nerGearCategoryPath(input)?.split(" > ").pop() ?? "");
}

/** For the test: every path must exist in the official list. */
export const NER_GEAR_PATHS = [...new Set(RULES.map(([path]) => path))];

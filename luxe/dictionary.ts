/**
 * The Luxe wording, once: what the supplier writes → our code → French, German, English.
 * `npx tsx scripts/luxe/theme-wording.ts` turns it into the theme snippet `luxe-t.liquid`.
 */
export type Words = readonly [fr: string, de: string, en: string];

/** Words of the pages themselves. */
export const PAGE: Record<string, Words> = {
  title: ["Luxe", "Luxus", "Luxury"],
  intro: ["Sacs de maisons, de seconde main. Chaque pièce est unique et son état est décrit en détail.", "Taschen grosser Modehäuser aus zweiter Hand. Jedes Stück ist ein Einzelstück, sein Zustand genau beschrieben.", "Pre-owned bags from the great houses. Each piece is one of a kind, with its condition described in detail."],
  all_houses: ["Toutes les maisons", "Alle Häuser", "All houses"],
  all_types: ["Toutes les pièces", "Alle Stücke", "All pieces"],
  houses: ["Maisons", "Häuser", "Houses"],
  sort: ["Trier", "Sortieren", "Sort"],
  sort_manual: ["Notre sélection", "Unsere Auswahl", "Our selection"],
  sort_new: ["Nouveautés", "Neuheiten", "New arrivals"],
  sort_up: ["Prix croissant", "Preis aufsteigend", "Price, low to high"],
  sort_down: ["Prix décroissant", "Preis absteigend", "Price, high to low"],
  pieces: ["pièces", "Stücke", "pieces"],
  piece: ["pièce", "Stück", "piece"],
  more: ["Voir plus", "Mehr anzeigen", "Show more"],
  empty: ["Aucune pièce ne correspond à ces choix.", "Kein Stück entspricht dieser Auswahl.", "No piece matches these choices."],
  reset: ["Tout afficher", "Alle anzeigen", "Show all"],
  add: ["Ajouter au panier", "In den Warenkorb", "Add to cart"],
  sold: ["Vendu", "Verkauft", "Sold"],
  unique: ["Pièce unique, de seconde main.", "Einzelstück aus zweiter Hand.", "One of a kind, pre-owned."],
  condition: ["État", "Zustand", "Condition"],
  dimensions: ["Dimensions", "Masse", "Dimensions"],
  details: ["Détails", "Details", "Details"],
  material: ["Matière", "Material", "Material"],
  color: ["Couleur", "Farbe", "Colour"],
  year: ["Année", "Jahr", "Year"],
  inclusions: ["Accessoires fournis", "Mitgeliefertes Zubehör", "Included"],
  none: ["Aucun", "Keines", "None"],
  also: ["De la même maison", "Vom selben Haus", "From the same house"],
  conditions_title: ["Comment nous décrivons l’état", "So beschreiben wir den Zustand", "How we describe condition"],
  width: ["Largeur", "Breite", "Width"],
  height: ["Hauteur", "Höhe", "Height"],
  depth: ["Profondeur", "Tiefe", "Depth"],
  handle_drop: ["Hauteur des anses", "Henkelhöhe", "Handle drop"],
  strap_drop: ["Hauteur de la bandoulière", "Riemenhöhe", "Strap drop"],
  length: ["Longueur", "Länge", "Length"],
  photo: ["Photo", "Foto", "Photo"],
  nodefect: ["Aucun défaut relevé.", "Keine Mängel festgestellt.", "No flaws noted."],
  c_unworn: ["Neuf", "Neu", "New"],
  c_pristine: ["Comme neuf", "Neuwertig", "Like new"],
  c_excellent: ["Excellent", "Ausgezeichnet", "Excellent"],
  c_good: ["Bon", "Gut", "Good"],
  cd_unworn: ["Jamais porté, sans défaut.", "Nie getragen, ohne Mängel.", "Never used, no flaws."],
  cd_pristine: ["Aucune trace d’usage.", "Keine Gebrauchsspuren.", "No signs of use."],
  cd_excellent: ["Porté et bien entretenu, quelques traces légères.", "Getragen und gut gepflegt, wenige leichte Spuren.", "Used and well kept, a few light marks."],
  cd_good: ["Traces d’usage visibles, toutes décrites sur la fiche.", "Sichtbare Gebrauchsspuren, alle im Detail beschrieben.", "Visible signs of use, all described on the page."],
};

/** Supplier term → [code, fr, de, en]. */
export type Term = readonly [code: string, fr: string, de: string, en: string];

/** Where a mark is (« Handle/Strap Feature(s) Minor Wear »). */
export const PARTS: Record<string, Term> = {
  "Handle/Strap": ["handle", "Anse et bandoulière", "Henkel und Riemen", "Handle and strap"],
  "Exterior Side": ["side", "Côtés", "Seiten", "Sides"],
  "Interior Lining": ["lining", "Doublure", "Futter", "Lining"],
  "Front": ["front", "Face avant", "Vorderseite", "Front"],
  "Zipper": ["zip", "Fermeture éclair", "Reissverschluss", "Zip"],
  "Exterior Back": ["back", "Dos", "Rückseite", "Back"],
  "Practical Attachment": ["hardware", "Attaches métalliques", "Metallteile", "Hardware"],
  "Corners": ["corners", "Coins", "Ecken", "Corners"],
  "Exterior Bottom": ["bottom", "Dessous", "Unterseite", "Base"],
  "Closure": ["closure", "Fermoir", "Verschluss", "Clasp"],
  "Interior Pocket": ["inpocket", "Poche intérieure", "Innentasche", "Inside pocket"],
  "Exterior Top": ["top", "Dessus", "Oberseite", "Top"],
  "Exterior Pocket": ["outpocket", "Poche extérieure", "Aussentasche", "Outside pocket"],
  "Embellishment": ["trim", "Ornements", "Verzierungen", "Embellishments"],
  "Key": ["key", "Clés", "Schlüssel", "Keys"],
  "Exterior Leather/Fabric Zipper Pull": ["pull", "Tirette extérieure", "Äusserer Zipper-Anhänger", "Outer zip pull"],
  "Interior Leather/Fabric Zipper Pull": ["inpull", "Tirette intérieure", "Innerer Zipper-Anhänger", "Inner zip pull"],
};

/** What the mark is. A mark missing here keeps the piece out of the section. */
export const MARKS: Record<string, Term> = {
  "Minor Wear": ["wear", "Légère usure", "Leichte Abnutzung", "Light wear"],
  "Minor Stains": ["stains", "Légères taches", "Leichte Flecken", "Light stains"],
  "Minor Scratches": ["scratches", "Fines rayures", "Feine Kratzer", "Fine scratches"],
  "Minor Creases": ["creases", "Légers plis", "Leichte Falten", "Light creases"],
  "Minor Discoloration": ["discoloration", "Légère décoloration", "Leichte Verfärbung", "Slight discolouration"],
  "Minor Rust/Tarnish": ["tarnish", "Légère oxydation", "Leichte Oxidation", "Light tarnish"],
  "Minor Water Mark": ["water", "Légère trace d’eau", "Leichte Wasserspur", "Light water mark"],
  "Minor Cut Stitching": ["cutstitch", "Quelques points de couture coupés", "Einzelne Nahtstiche gerissen", "A few cut stitches"],
  "Minor Loose Stitching": ["loosestitch", "Couture légèrement détendue", "Naht leicht gelockert", "Slightly loose stitching"],
  "Minor Out of Shape": ["shape", "Légère déformation", "Leichte Verformung", "Slightly out of shape"],
  "Minor Cracks": ["cracks", "Fines craquelures", "Feine Risse", "Fine cracks"],
  "Minor Transfer of Color": ["transfer", "Léger transfert de couleur", "Leichte Farbübertragung", "Slight colour transfer"],
  "Minor Pen Mark Stains": ["pen", "Petite trace de stylo", "Kleine Stiftspur", "Small pen mark"],
  "Minor Peeling": ["peeling", "Léger décollement", "Leichte Ablösung", "Light peeling"],
  "Minor Repainted": ["repainted", "Légère retouche de teinture", "Leichte Farbauffrischung", "Lightly retouched colour"],
  "Minor Splitting": ["splitting", "Tranche légèrement fendue", "Kante leicht gerissen", "Slight splitting at the edge"],
  "Minor Damages": ["damage", "Petit défaut", "Kleiner Mangel", "Small flaw"],
  "Minor Sticky": ["sticky", "Surface légèrement collante", "Oberfläche leicht klebrig", "Slightly sticky surface"],
};

/** Colours. */
export const COLORS: Record<string, Term> = {
  "Black": ["black", "Noir", "Schwarz", "Black"],
  "White": ["white", "Blanc", "Weiss", "White"],
  "Beige": ["beige", "Beige", "Beige", "Beige"],
  "Brown": ["brown", "Brun", "Braun", "Brown"],
  "Camel": ["camel", "Camel", "Camel", "Camel"],
  "Taupe": ["taupe", "Taupe", "Taupe", "Taupe"],
  "Grey": ["grey", "Gris", "Grau", "Grey"],
  "Blue": ["blue", "Bleu", "Blau", "Blue"],
  "Navy": ["navy", "Bleu marine", "Marineblau", "Navy"],
  "Green": ["green", "Vert", "Grün", "Green"],
  "Red": ["red", "Rouge", "Rot", "Red"],
  "Burgundy": ["burgundy", "Bordeaux", "Bordeauxrot", "Burgundy"],
  "Pink": ["pink", "Rose", "Rosa", "Pink"],
  "Purple": ["purple", "Violet", "Violett", "Purple"],
  "Yellow": ["yellow", "Jaune", "Gelb", "Yellow"],
  "Orange": ["orange", "Orange", "Orange", "Orange"],
  "Gold": ["gold", "Doré", "Gold", "Gold"],
  "Silver": ["silver", "Argenté", "Silber", "Silver"],
  "Multicolor": ["multi", "Multicolore", "Mehrfarbig", "Multicolour"],
  "Cream": ["cream", "Crème", "Creme", "Cream"],
  "Gray": ["grey", "Gris", "Grau", "Grey"],
};

/** Materials. Python, crocodile and other exotic skins are left out on purpose: they need permits to enter Switzerland. */
export const MATERIALS: Record<string, Term> = {
  "Caviar Leather": ["caviar", "Cuir caviar", "Kaviarleder", "Caviar leather"],
  "Monogram Canvas Fabric": ["monogram", "Toile Monogram", "Monogram-Canvas", "Monogram canvas"],
  "Calf Leather": ["calf", "Cuir de veau", "Kalbsleder", "Calf leather"],
  "Lambskin Leather": ["lamb", "Cuir d’agneau", "Lammleder", "Lambskin"],
  "Vachetta leather Leather": ["vachetta", "Cuir naturel", "Naturleder", "Vachetta leather"],
  "Damier Canvas Fabric": ["damier", "Toile Damier", "Damier-Canvas", "Damier canvas"],
  "Canvas Fabric": ["canvas", "Toile", "Canvas", "Canvas"],
  "Coated Canvas Fabric": ["coated", "Toile enduite", "Beschichtetes Canvas", "Coated canvas"],
  "Patent Leather": ["patent", "Cuir verni", "Lackleder", "Patent leather"],
  "Saffiano Leather": ["saffiano", "Cuir Saffiano", "Saffiano-Leder", "Saffiano leather"],
  "Nappa Leather": ["nappa", "Cuir nappa", "Nappaleder", "Nappa leather"],
  "Nubuck Leather": ["nubuck", "Nubuck", "Nubuk", "Nubuck"],
  "Velvet Fabric": ["velvet", "Velours", "Samt", "Velvet"],
  "Suede Leather": ["suede", "Suède", "Wildleder", "Suede"],
  "Goat Leather": ["goat", "Cuir de chèvre", "Ziegenleder", "Goatskin"],
  "Deer Leather": ["deer", "Cuir de cerf", "Hirschleder", "Deerskin"],
  "Nylon Fabric": ["nylon", "Nylon", "Nylon", "Nylon"],
  "Denim Fabric": ["denim", "Denim", "Denim", "Denim"],
  "Tweed Fabric": ["tweed", "Tweed", "Tweed", "Tweed"],
  "Wool Fabric": ["wool", "Laine", "Wolle", "Wool"],
  "Cotton Fabric": ["cotton", "Coton", "Baumwolle", "Cotton"],
  "Shearling Natural Material": ["shearling", "Mouton retourné", "Lammfell", "Shearling"],
};

/** What comes with the piece. */
export const INCLUSIONS: Record<string, Term> = {
  "Shoulder Strap": ["strap", "Bandoulière", "Schulterriemen", "Shoulder strap"],
  "Padlock": ["padlock", "Cadenas", "Vorhängeschloss", "Padlock"],
  "Key": ["keys", "Clé", "Schlüssel", "Key"],
  "Dust bag": ["dustbag", "Housse", "Staubbeutel", "Dust bag"],
  "Charm": ["charm", "Breloque", "Anhänger", "Charm"],
  "Name tag": ["nametag", "Porte-nom", "Namensanhänger", "Name tag"],
  "Box": ["box", "Boîte", "Schachtel", "Box"],
  "Authenticity card": ["card", "Carte d’authenticité", "Echtheitskarte", "Authenticity card"],
  "Pouch": ["pouch", "Pochette", "Pochette", "Pouch"],
};

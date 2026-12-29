export type ReturnsLocale = "fr" | "en" | "de";

export type ReturnsEntryRule = { tone: "green" | "red" | "neutral"; text: string };

export type ReturnsCopy = {
  brand: string;
  pageTitle: string;
  pageSubtitle: string;
  steps: { order: string; products: string; confirm: string };
  langLabel: string;
  orderNumberLabel: string;
  orderNumberHint: string;
  orderNumberPlaceholder: string;
  orderNumberInvalid: string;
  emailLabel: string;
  emailHint: string;
  emailPlaceholder: string;
  emailInvalid: string;
  continue: string;
  checking: string;
  back: string;
  /** Highlighted promo bar at the very top of the portal. */
  promoBanner: string;
  /** Conditions shown on the entry step, before anything starts (like Wethenew). */
  entryRulesTitle: string;
  entryRules: ReturnsEntryRule[];
  productsTitle: string;
  productsHint: string;
  noEligibleProducts: string;
  excludedTitle: string;
  excludedSaleOrPromo: string;
  excludedPriceOverLimit: string;
  excludedFinalSale: string;
  returnPolicyExcluded: string;
  /** Delivered in the EU: no exchange, the return for a refund only. */
  euNoExchange: string;
  quantity: string;
  max: string;
  orderedSizeLabel: string;
  reasonLabel: string;
  reasons: Record<string, string>;
  commentLabel: string;
  commentHint: string;
  commentPlaceholder: string;
  consentLabel: string;
  consentRequiredError: string;
  policyLinkLabel: string;
  policyLinkHref: string;
  returnWindowExpired: string;
  validateReturn: string;
  validating: string;
  selectOneProduct: string;
  successTitle: string;
  successBody: string;
  successNextTitle: string;
  successNext: string[];
  downloadLabel: string;
  tracking: string;
  anotherRequest: string;
  lookupFailed: string;
  orderHelpTitle: string;
  orderHelpIntro: string;
  orderHelpItems: string[];
  pathTitle: string;
  pathReturnTitle: string;
  pathReturnHint: string;
  /** Green line on the return card: store credit = free label + CHF 10. */
  pathReturnBadgeCredit: string;
  /** Red line on the return card: card refund = label at the customer's cost. */
  pathReturnBadgeCard: string;
  /** EU delivery: the green line without the label (no Post label from the EU). */
  pathReturnBadgeCreditEu: string;
  pathExchangeTitle: string;
  pathExchangeHint: string;
  /** Green line on the exchange card: free prepaid label. */
  pathExchangeBadge: string;
  exchangeModeTitle: string;
  exchangeModeSize: string;
  exchangeModeOther: string;
  catalogSearchLabel: string;
  catalogSearchPlaceholder: string;
  catalogSearchEmpty: string;
  catalogSearchLoading: string;
  catalogBrowseLabel: string;
  catalogResultsLabel: string;
  catalogPickSize: string;
  replacementLabel: string;
  replacementLoading: string;
  replacementNone: string;
  replacementNoneOutOfStock: string;
  exchangeMultiQtyHint: string;
  replacementPickRequired: string;
  exchangePriceDiffDue: string;
  payExchangeDiff: string;
  validateExchange: string;
  successTitleExchange: string;
  successBodyExchange: string;
  successNextExchange: string[];
  exchangePayBeforeLabelTitle: string;
  exchangePayBeforeLabelBody: string;
  /** Lead-in before mailto contact on payment-pending success. */
  exchangePayBeforeLabelContact: string;
  exchangeContactEmail: string;
  /** One line after the pay button when label waits on payment. */
  exchangePayBeforeLabelAfterPay: string;
  exchangePayBeforeLabelNext: string[];
  successRequestReceivedTitle: string;
  successRequestReceivedBody: string;
  /** EU delivery: the same, without the Post label. */
  successRequestReceivedBodyEu: string;
  /** A voluntary return accepted at once: the label is on the page and in the mail. */
  successAcceptedBody: string;
  successEmailHint: string;
  successPayEmailHint: string;
  exchangeCreditDue: string;
  /** Our-fault reasons (wrong item, defect): apology panel + preference. */
  problemTitle: string;
  problemBody: string;
  /** EU delivery: the same, without the free label. */
  problemBodyEu: string;
  problemPhotoHint: string;
  problemPrefTitle: string;
  problemPrefReplacement: string;
  problemPrefRefund: string;
  problemSuccessHint: string;
  confirmSummaryTitle: string;
  confirmEditProducts: string;
  confirmReason: string;
  confirmReplacement: string;
  /** Recap line: "Echange pour la {size}" */
  confirmExchangeForSize: string;
  confirmPathReturn: string;
  confirmPathExchange: string;
  /** Size picker: only show Δ vs ordered pair */
  priceDiffSame: string;
  priceDiffPlus: string;
  priceDiffMinus: string;
  confirmMoneyTitle: string;
  confirmAmountDue: string;
  confirmAmountSave: string;
  confirmAmountEven: string;
  confirmPayBeforeShip: string;
  confirmRefundOriginal: string;
  confirmRefundStoreCredit: string;
  confirmRefundRuleHint: string;
  confirmReturnRefundTitle: string;
  confirmReturnRefundAmount: string;
  /** Return path: how the customer wants the money back (required choice, nothing pre-selected). */
  refundChoiceTitle: string;
  refundChoiceRequired: string;
  refundChoiceCredit: string;
  refundChoiceCreditBadge: string;
  refundChoiceCard: string;
  refundChoiceCardBadge: string;
  refundChoiceCardEu: string;
  /** EU delivery: the return postage is the customer's (the Post labels only work from Switzerland). */
  refundChoiceCreditBadgeEu: string;
  refundChoiceCardBadgeEu: string;
  refundChoiceCreditShort: string;
  refundChoiceCardShort: string;
  returnAlreadyInProgress: string;
  /** Entry screen opened with ?intent=withdrawal (the shop's footer link). */
  withdrawalEntryTitle: string;
  withdrawalEntryHint: string;
  /**
   * EU withdrawal (delivered in the EU, voluntary return for money back): the submit button, the sentence above it
   * and the confirmation. Button wording set by the law (Directive (EU) 2023/2673, § 356a BGB): do not rephrase.
   */
  withdrawalConfirm: string;
  withdrawalNotice: string;
  withdrawalReceivedTitle: string;
  /** "{at}": date and time of receipt, with the time zone. */
  withdrawalReceivedBody: string;
  withdrawalReceivedItems: string;
  withdrawalReceivedMail: string;
  /** Above the return instructions (lib/sav/returnAddress.ts), on the confirmation. */
  withdrawalReturnTitle: string;
};

const REASONS_FR = {
  SIZE_TOO_SMALL: "Taille trop petite",
  SIZE_TOO_LARGE: "Taille trop grande",
  UNWANTED: "Changement d’avis",
  NOT_AS_DESCRIBED: "Article non conforme à la description",
  WRONG_ITEM: "Mauvais article reçu",
  DEFECTIVE: "Article endommagé ou défectueux",
  STYLE: "Style ne convient pas",
  COLOR: "Couleur ne convient pas",
  OTHER: "Autre raison",
};

const REASONS_EN = {
  SIZE_TOO_SMALL: "Size was too small",
  SIZE_TOO_LARGE: "Size was too large",
  UNWANTED: "Changed my mind",
  NOT_AS_DESCRIBED: "Item not as described",
  WRONG_ITEM: "Wrong item received",
  DEFECTIVE: "Damaged or defective",
  STYLE: "Style",
  COLOR: "Color",
  OTHER: "Other reason",
};

const REASONS_DE = {
  SIZE_TOO_SMALL: "Grösse war zu klein",
  SIZE_TOO_LARGE: "Grösse war zu gross",
  UNWANTED: "Meinung geändert",
  NOT_AS_DESCRIBED: "Artikel nicht wie beschrieben",
  WRONG_ITEM: "Falscher Artikel erhalten",
  DEFECTIVE: "Beschädigt oder defekt",
  STYLE: "Stil",
  COLOR: "Farbe",
  OTHER: "Anderer Grund",
};

export const RETURNS_COPY: Record<ReturnsLocale, ReturnsCopy> = {
  fr: {
    brand: "Resell Lausanne",
    pageTitle: "Resell Lausanne",
    pageSubtitle: "",
    steps: { order: "1. Commande", products: "2. Article", confirm: "3. Confirmer" },
    langLabel: "Langue",
    orderNumberLabel: "Numéro de commande",
    orderNumberHint: "Seulement le # suivi de chiffres. Exemple : #6141",
    orderNumberPlaceholder: "6141",
    orderNumberInvalid: "Format incorrect. Écrivez comme ceci : #6141",
    emailLabel: "Votre e-mail de commande",
    emailHint: "Le même e-mail que lors de l'achat.",
    emailPlaceholder: "exemple@email.com",
    emailInvalid: "E-mail invalide. Vérifiez l'orthographe.",
    continue: "Continuer",
    checking: "Vérification en cours…",
    back: "Retour",
    promoBanner: "Échange ou avoir magasin : +10 CHF offerts sur votre avoir et étiquette de retour gratuite.",
    entryRulesTitle: "Échange et retour, en clair",
    entryRules: [
      { tone: "green", text: "Échange ou avoir magasin : étiquette de retour offerte, et 10 CHF offerts en plus sur l'avoir." },
      { tone: "red", text: "Remboursement sur votre carte : montant intégral, mais l'étiquette de retour est à votre charge (env. 7 CHF à la Poste)." },
      { tone: "neutral", text: "14 jours après la livraison, paire non portée, dans sa boîte d'origine." },
      { tone: "neutral", text: "Mauvais article ou défaut ? On prend tout en charge, étiquette offerte." },
    ],
    productsTitle: "Quel article est concerné ?",
    productsHint: "Cochez le ou les produits concernés.",
    noEligibleProducts: "Aucun article disponible pour un retour sur cette commande.",
    excludedTitle: "Articles non éligibles au retour",
    excludedSaleOrPromo:
      "Article Soldes / promo (prix barré) — retour non accepté en ligne.",
    excludedFinalSale: "Pièce Luxe : vente finale, ni reprise ni échangée.",
    excludedPriceOverLimit: "Article à plus de CHF 650.– — retour non accepté en ligne.",
    returnPolicyExcluded:
      "Aucun article de cette commande ne peut être repris : les pièces Luxe sont en vente finale.",
    euNoExchange:
      "Commande livrée dans l'Union européenne : nous ne proposons pas d'échange, car la nouvelle taille repasserait la douane. Renvoyez l'article pour être remboursé, puis commandez la taille souhaitée.",
    quantity: "Quantité",
    max: "max",
    orderedSizeLabel: "Taille",
    reasonLabel: "Pourquoi ce retour ?",
    reasons: REASONS_FR,
    commentLabel: "Remarque",
    commentHint: "Facultatif",
    commentPlaceholder: "Ex. trop petit, trop grand…",
    consentLabel:
      "J'ai pris connaissance des conditions de retour et j'accepte de suivre la procédure en ligne.",
    consentRequiredError: "Vous devez accepter les conditions de retour pour continuer.",
    policyLinkLabel: "Voir les conditions de retour",
    policyLinkHref: "https://www.resell-lausanne.ch/pages/faq?category=echanges-et-retours",
    returnWindowExpired:
      "Le délai de retour de 14 jours après livraison est dépassé pour cette commande.",
    validateReturn: "Valider mon retour",
    validating: "Envoi en cours…",
    selectOneProduct: "Cochez au moins un article.",
    successTitle: "Votre retour est enregistré",
    successBody: "Prochaine étape : suivez l'e-mail de confirmation.",
    successNextTitle: "Que faire maintenant ?",
    successNext: [
      "Attendez notre e-mail de validation (1 à 2 jours ouvrés) : il contient votre étiquette de retour La Poste : prépayée si vous avez choisi l'avoir, à payer au guichet pour un remboursement sur votre moyen de paiement. N'envoyez rien avant.",
      "Gardez la paire non portée, dans sa boîte d'origine, avec tous ses accessoires.",
      "Déposez le colis à la Poste. Avoir choisi : rien à payer. Remboursement carte : vous payez l'envoi au guichet.",
      "Dès que la paire est contrôlée, votre remboursement ou votre avoir (+10 CHF offerts) part.",
    ],
    downloadLabel: "Télécharger l'étiquette PDF",
    tracking: "Numéro de suivi",
    anotherRequest: "Faire un autre retour",
    lookupFailed:
      "Commande introuvable. Vérifiez le numéro (#6141) et l'e-mail exact de l'achat.",
    orderHelpTitle: "Où trouver mon numéro de commande ?",
    orderHelpIntro: "Le numéro commence toujours par #. Exemple : #6141",
    orderHelpItems: [
      "Dans l'e-mail de confirmation d'achat.",
      "Dans votre compte client > Mes commandes.",
      "Sur la facture PDF reçue par e-mail.",
    ],
    pathTitle: "Que voulez-vous faire ?",
    pathReturnTitle: "Me faire rembourser",
    pathReturnHint: "Avoir magasin ou remboursement sur votre carte.",
    pathReturnBadgeCredit: "Avoir : +10 CHF offerts, étiquette offerte",
    pathReturnBadgeCard: "Carte : étiquette à votre charge (env. 7 CHF)",
    pathReturnBadgeCreditEu: "Avoir : +10 CHF offerts",
    pathExchangeTitle: "Échanger ma paire",
    pathExchangeHint: "Autre taille ou autre modèle, on s'occupe du reste.",
    pathExchangeBadge: "Étiquette de retour offerte",
    exchangeModeTitle: "Que souhaitez-vous à la place ?",
    exchangeModeSize: "Une autre taille",
    exchangeModeOther: "Une autre paire",
    catalogSearchLabel: "Chercher sur le site",
    catalogSearchPlaceholder: "Dunk, Samba, Jordan…",
    catalogSearchEmpty: "Aucune paire en stock pour cette recherche.",
    catalogSearchLoading: "Recherche…",
    catalogBrowseLabel: "Nos paires disponibles",
    catalogResultsLabel: "Résultats",
    catalogPickSize: "Choisissez la taille",
    replacementLabel: "Tailles proches de la vôtre",
    replacementLoading: "Chargement des tailles…",
    replacementNone: "Aucune variante disponible pour un échange en ligne.",
    replacementNoneOutOfStock:
      "Les autres tailles de ce modèle sont en rupture de stock pour un échange en ligne.",
    exchangeMultiQtyHint:
      "Plusieurs paires sur cette ligne : une seule nouvelle taille s'appliquera à toutes les quantités retournées.",
    replacementPickRequired: "Choisissez une variante de remplacement pour chaque article.",
    exchangePriceDiffDue: "Différence à régler : CHF {amount}",
    payExchangeDiff: "Payer la différence (lien sécurisé)",
    validateExchange: "Valider mon échange",
    successTitleExchange: "Demande d'échange prise en compte",
    successBodyExchange:
      "Merci. Votre demande est enregistrée. Vous allez recevoir un e-mail avec la suite.",
    successNextExchange: [
      "Surveillez votre e-mail : votre étiquette de retour prépayée et les instructions arrivent.",
      "Emballez la paire non portée dans sa boîte d'origine.",
      "Déposez le colis à la Poste — rien à payer, l'étiquette est offerte.",
      "Dès que la paire est contrôlée, votre nouvelle paire part.",
    ],
    exchangePayBeforeLabelTitle: "Demande d'échange enregistrée",
    exchangePayBeforeLabelBody:
      "Merci, vous recevrez un e-mail avec les informations de paiement séparément. Si vous voulez un traitement prioritaire de votre commande, vous pouvez finaliser le paiement directement sur cette page. Veuillez noter que vous recevrez l'étiquette prépayée pour renvoyer la paire uniquement après le paiement de la différence.",
    exchangePayBeforeLabelContact:
      "Si vous avez des questions, contactez-nous par e-mail avec la référence du retour :",
    exchangeContactEmail: "contact@resell-lausanne.ch",
    exchangePayBeforeLabelAfterPay:
      "Une fois le paiement validé, vous recevrez par e-mail l'étiquette prépayée pour renvoyer la paire et les instructions.",
    exchangePayBeforeLabelNext: [
      "Une fois le paiement validé, vous recevrez par e-mail l'étiquette prépayée pour renvoyer la paire et les instructions.",
    ],
    successAcceptedBody:
      "Votre retour est accepté. Votre étiquette de retour est ci-dessous et dans l'e-mail que nous venons de vous envoyer, avec toutes les instructions. Le remboursement ou l'avoir suit dès que le colis est arrivé et contrôlé chez nous.",
    successRequestReceivedTitle: "Demande prise en compte",
    successRequestReceivedBody:
      "Votre demande est enregistrée. Nous la validons (en général sous 1 à 2 jours ouvrés) puis vous recevez par e-mail votre étiquette de retour et les instructions. N'envoyez rien avant notre accord.",
    successRequestReceivedBodyEu:
      "Votre demande est enregistrée. Nous la validons (en général sous 1 à 2 jours ouvrés) puis vous recevez par e-mail les instructions de renvoi. N'envoyez rien avant notre accord.",
    successEmailHint: "Vérifiez votre boîte mail (et les spams).",
    successPayEmailHint: "",
    exchangeCreditDue: "Avoir prévu après contrôle : CHF {amount}",
    problemTitle: "Désolés pour ce souci — on règle ça vite.",
    problemBody:
      "Ce n'est pas normal, et c'est pour nous : l'étiquette de retour est offerte et votre dossier passe en priorité.",
    problemBodyEu: "Ce n'est pas normal, et c'est pour nous : votre dossier passe en priorité.",
    problemPhotoHint:
      "Pour accélérer le traitement : répondez à l'e-mail de confirmation avec 2–3 photos du problème (paire et boîte).",
    problemPrefTitle: "Que préférez-vous ?",
    problemPrefReplacement: "Recevoir la bonne paire (recommandé)",
    problemPrefRefund: "Être remboursé",
    problemSuccessHint:
      "Pour accélérer : répondez à notre e-mail de confirmation avec 2–3 photos du problème (paire et boîte).",
    confirmSummaryTitle: "Récapitulatif",
    confirmEditProducts: "Modifier",
    confirmReason: "Motif",
    confirmReplacement: "Remplacement",
    confirmExchangeForSize: "Échange pour la {size}",
    confirmPathReturn: "Retour",
    confirmPathExchange: "Échange",
    priceDiffSame: "Même prix",
    priceDiffPlus: "+ CHF {amount}",
    priceDiffMinus: "− CHF {amount}",
    confirmMoneyTitle: "Différence de prix",
    confirmAmountDue: "CHF {amount}",
    confirmAmountSave: "Économie CHF {amount}",
    confirmAmountEven: "CHF 0.00",
    confirmPayBeforeShip:
      "Pas d'expédition / étiquette avant règlement de la différence.",
    confirmRefundOriginal:
      "Remboursement de CHF {amount} sur votre moyen de paiement initial (écart ≤ CHF 50).",
    confirmRefundStoreCredit:
      "Avoir magasin de CHF {amount} (écart > CHF 50).",
    confirmRefundRuleHint:
      "Écart ≤ CHF 50 → remboursement sur le moyen de paiement d'origine. Au-delà → avoir magasin.",
    confirmReturnRefundTitle: "Montant après contrôle",
    confirmReturnRefundAmount: "Montant estimé : CHF {amount}",
    refundChoiceTitle: "Comment voulez-vous être remboursé ?",
    refundChoiceRequired: "Choisissez avoir magasin ou remboursement.",
    refundChoiceCredit: "Avoir magasin : CHF {amount}",
    refundChoiceCreditBadge: "+10 CHF offerts · étiquette de retour offerte",
    refundChoiceCard: "Remboursement carte / TWINT : CHF {amount}",
    refundChoiceCardBadge: "Étiquette de retour à votre charge (env. 7 CHF à la Poste)",
    refundChoiceCardEu: "Remboursement intégral carte / TWINT : CHF {amount} (plus la livraison standard si vous vous rétractez de toute la commande)",
    refundChoiceCreditBadgeEu: "+10 CHF offerts",
    refundChoiceCardBadgeEu: "Frais de renvoi à votre charge",
    refundChoiceCreditShort: "Avoir magasin",
    refundChoiceCardShort: "Remboursement carte",
    returnAlreadyInProgress: "Un retour est déjà en cours pour cette commande. Vérifiez vos e-mails ou écrivez-nous : contact@resell-lausanne.ch",
    withdrawalEntryTitle: "Se rétracter du contrat",
    withdrawalEntryHint: "Indiquez votre numéro de commande et l'e-mail utilisé pour l'achat : vous choisissez ensuite les articles concernés et confirmez votre rétractation.",
    withdrawalConfirm: "Confirmer la rétractation",
    withdrawalNotice:
      "En cliquant sur « Confirmer la rétractation », vous déclarez vous rétracter du contrat pour les articles sélectionnés. Vous recevrez un accusé de réception par e-mail, avec la date et l'heure. Le remboursement couvre les articles et, si vous vous rétractez de toute la commande, les frais de livraison standard. Les frais de renvoi sont à votre charge.",
    withdrawalReceivedTitle: "Rétractation reçue",
    withdrawalReceivedBody:
      "Nous avons bien reçu votre rétractation {at}.",
    withdrawalReceivedItems: "Articles concernés par la rétractation",
    withdrawalReceivedMail: "Un accusé de réception avec ces informations vient de vous être envoyé par e-mail.",
    withdrawalReturnTitle: "Comment nous renvoyer les articles",
  },
  en: {
    brand: "Resell Lausanne",
    pageTitle: "Resell Lausanne",
    pageSubtitle: "",
    steps: { order: "1. Order", products: "2. Item", confirm: "3. Confirm" },
    langLabel: "Language",
    orderNumberLabel: "Order number",
    orderNumberHint: "Only # followed by digits. Example: #6141",
    orderNumberPlaceholder: "6141",
    orderNumberInvalid: "Wrong format. Write it like this: #6141",
    emailLabel: "Your order email",
    emailHint: "Same email used when you bought the item.",
    emailPlaceholder: "example@email.com",
    emailInvalid: "Invalid email. Please check spelling.",
    continue: "Continue",
    checking: "Checking...",
    back: "Back",
    promoBanner: "Exchange or store credit: +CHF 10 extra on your credit and a free return label.",
    entryRulesTitle: "Exchanges and returns, made simple",
    entryRules: [
      { tone: "green", text: "Exchange or store credit: free prepaid return label, plus CHF 10 extra on the credit." },
      { tone: "red", text: "Refund to your card: full amount, but the return label is at your cost (about CHF 7 at the Post Office)." },
      { tone: "neutral", text: "Within 14 days of delivery, unworn, in the original box." },
      { tone: "neutral", text: "Wrong item or defect? On us, free label, priority handling." },
    ],
    productsTitle: "Which item is concerned?",
    productsHint: "Tick the product(s) concerned.",
    noEligibleProducts: "No returnable items found for this order.",
    excludedTitle: "Items not eligible for return",
    excludedSaleOrPromo: "Sale / promo item (compare-at price) — online return not accepted.",
    excludedFinalSale: "Luxury piece: final sale, no return or exchange.",
    excludedPriceOverLimit: "Item over CHF 650 — online return not accepted.",
    returnPolicyExcluded:
      "No item on this order can be returned: luxury pieces are a final sale.",
    euNoExchange:
      "Order delivered in the European Union: we do not offer exchanges, because the new size would go through customs again. Send the item back for a refund, then order the size you want.",
    quantity: "Quantity",
    max: "max",
    orderedSizeLabel: "Size",
    reasonLabel: "Why this return?",
    reasons: REASONS_EN,
    commentLabel: "Note",
    commentHint: "Optional",
    commentPlaceholder: "e.g. too small, too big…",
    consentLabel:
      "I have read the return conditions and I agree to follow the online return process.",
    consentRequiredError: "You must accept the return conditions to continue.",
    policyLinkLabel: "View return FAQ",
    policyLinkHref: "https://www.resell-lausanne.ch/en/pages/faq?category=echanges-et-retours",
    returnWindowExpired:
      "The 14-day return window after delivery has passed for this order.",
    validateReturn: "Confirm my return",
    validating: "Sending...",
    selectOneProduct: "Please select at least one item.",
    successTitle: "Your return is registered",
    successBody: "Next: follow the confirmation email.",
    successNextTitle: "What to do now?",
    successNext: [
      "Wait for our validation e-mail (1 to 2 working days): it has your Swiss Post return label: prepaid if you chose store credit, to be paid at the counter for a refund to your payment method. Do not send anything before.",
      "Keep the pair unworn, in its original box, with all accessories.",
      "Drop the parcel at the Post Office. Store credit: nothing to pay. Card refund: you pay the shipping at the counter.",
      "As soon as the pair is checked, your refund or store credit (+CHF 10 extra) goes out.",
    ],
    downloadLabel: "Download PDF label",
    tracking: "Tracking number",
    anotherRequest: "Start another return",
    lookupFailed:
      "Order not found. Check the number (#6141) and the exact checkout email.",
    orderHelpTitle: "Where is my order number?",
    orderHelpIntro: "The number always starts with #. Example: #6141",
    orderHelpItems: [
      "In your order confirmation email.",
      "In your customer account > My orders.",
      "On the PDF invoice sent by email.",
    ],
    pathTitle: "What would you like to do?",
    pathReturnTitle: "Get refunded",
    pathReturnHint: "Store credit, or refund to your card.",
    pathReturnBadgeCredit: "Credit: +CHF 10 extra, free label",
    pathReturnBadgeCard: "Card: label at your cost (about CHF 7)",
    pathReturnBadgeCreditEu: "Credit: +CHF 10 extra",
    pathExchangeTitle: "Exchange my pair",
    pathExchangeHint: "Another size or another model — we handle the rest.",
    pathExchangeBadge: "Free prepaid return label",
    exchangeModeTitle: "What do you want instead?",
    exchangeModeSize: "Another size",
    exchangeModeOther: "Another pair",
    catalogSearchLabel: "Search the shop",
    catalogSearchPlaceholder: "Dunk, Samba, Jordan…",
    catalogSearchEmpty: "No in-stock pair for this search.",
    catalogSearchLoading: "Searching…",
    catalogBrowseLabel: "Available pairs",
    catalogResultsLabel: "Results",
    catalogPickSize: "Pick the size",
    replacementLabel: "Sizes close to yours",
    replacementLoading: "Loading sizes…",
    replacementNone: "No variant available online.",
    replacementNoneOutOfStock:
      "Other sizes of this model are out of stock for an online exchange.",
    exchangeMultiQtyHint:
      "Multiple pairs on this line: one replacement size applies to all returned units.",
    replacementPickRequired: "Pick a replacement for each item.",
    exchangePriceDiffDue: "Amount due: CHF {amount}",
    payExchangeDiff: "Pay the difference (secure link)",
    validateExchange: "Confirm exchange",
    successTitleExchange: "Exchange request received",
    successBodyExchange:
      "Thanks — your request is registered. You will get an email with next steps.",
    successNextExchange: [
      "Watch your e-mail: your prepaid return label and the instructions are on the way.",
      "Pack the unworn pair in its original box.",
      "Drop the parcel at the Post Office — nothing to pay, the label is on us.",
      "As soon as the pair is checked, your new pair ships.",
    ],
    exchangePayBeforeLabelTitle: "Exchange request registered",
    exchangePayBeforeLabelBody:
      "Thank you — you will receive a separate email with the payment details. For priority processing, you can complete payment directly on this page. Please note: you will only receive the prepaid return label after the price difference is paid.",
    exchangePayBeforeLabelContact:
      "If you have questions, email us with your return reference:",
    exchangeContactEmail: "contact@resell-lausanne.ch",
    exchangePayBeforeLabelAfterPay:
      "Once payment is confirmed, you will receive the prepaid return label and instructions by email.",
    exchangePayBeforeLabelNext: [
      "Once payment is confirmed, you will receive the prepaid return label and instructions by email.",
    ],
    successAcceptedBody:
      "Your return is approved. Your return label is below and in the email we just sent you, with all the instructions. The refund or store credit follows as soon as the parcel has arrived and been checked.",
    successRequestReceivedTitle: "Request received",
    successRequestReceivedBody:
      "Your request is registered. We review it (usually within 1 to 2 working days), then you receive your return label and instructions by e-mail. Do not send anything before we agree.",
    successRequestReceivedBodyEu:
      "Your request is registered. We review it (usually within 1 to 2 working days), then you receive the return instructions by e-mail. Do not send anything before we agree.",
    successEmailHint: "Check your inbox (and spam).",
    successPayEmailHint: "",
    exchangeCreditDue: "Store credit after inspection: CHF {amount}",
    problemTitle: "Sorry about that — we'll fix it fast.",
    problemBody:
      "This is on us: the return label is free and your case gets priority handling.",
    problemBodyEu: "This is on us: your case gets priority handling.",
    problemPhotoHint:
      "To speed things up: reply to the confirmation e-mail with 2–3 photos of the issue (pair and box).",
    problemPrefTitle: "What would you prefer?",
    problemPrefReplacement: "Get the right pair (recommended)",
    problemPrefRefund: "Get refunded",
    problemSuccessHint:
      "To speed things up: reply to our confirmation e-mail with 2–3 photos of the issue (pair and box).",
    confirmSummaryTitle: "Summary",
    confirmEditProducts: "Edit",
    confirmReason: "Reason",
    confirmReplacement: "Replacement",
    confirmExchangeForSize: "Exchange for size {size}",
    confirmPathReturn: "Return",
    confirmPathExchange: "Exchange",
    priceDiffSame: "Same price",
    priceDiffPlus: "+ CHF {amount}",
    priceDiffMinus: "− CHF {amount}",
    confirmMoneyTitle: "Price difference",
    confirmAmountDue: "CHF {amount}",
    confirmAmountSave: "You save CHF {amount}",
    confirmAmountEven: "CHF 0.00",
    confirmPayBeforeShip: "No label / shipping until the difference is paid.",
    confirmRefundOriginal:
      "CHF {amount} refunded to your original payment method (gap ≤ CHF 50).",
    confirmRefundStoreCredit: "CHF {amount} store credit (gap > CHF 50).",
    confirmRefundRuleHint:
      "Gap ≤ CHF 50 → refund to original payment. Above → store credit.",
    confirmReturnRefundTitle: "Amount after inspection",
    confirmReturnRefundAmount: "Estimated amount: CHF {amount}",
    refundChoiceTitle: "How do you want to be refunded?",
    refundChoiceRequired: "Choose store credit or refund.",
    refundChoiceCredit: "Store credit: CHF {amount}",
    refundChoiceCreditBadge: "+CHF 10 extra · free prepaid return label",
    refundChoiceCard: "Refund to card / TWINT: CHF {amount}",
    refundChoiceCardBadge: "Return label at your cost (about CHF 7 at the Post Office)",
    refundChoiceCardEu: "Full refund to card / TWINT: CHF {amount} (plus standard delivery if you withdraw from the whole order)",
    refundChoiceCreditBadgeEu: "+CHF 10 extra",
    refundChoiceCardBadgeEu: "Return shipping at your cost",
    refundChoiceCreditShort: "Store credit",
    refundChoiceCardShort: "Card refund",
    returnAlreadyInProgress: "A return is already in progress for this order. Check your e-mail or write to us: contact@resell-lausanne.ch",
    withdrawalEntryTitle: "Withdraw from contract",
    withdrawalEntryHint: "Enter your order number and the e-mail used for the purchase: you then choose the items concerned and confirm your withdrawal.",
    withdrawalConfirm: "Confirm withdrawal",
    withdrawalNotice:
      "By clicking “Confirm withdrawal”, you declare that you withdraw from the contract for the selected items. You will receive an acknowledgement by e-mail, with the date and time. The refund covers the items and, if you withdraw from the whole order, the standard delivery cost. The cost of sending the items back is yours.",
    withdrawalReceivedTitle: "Withdrawal received",
    withdrawalReceivedBody:
      "We received your withdrawal {at}.",
    withdrawalReceivedItems: "Items covered by the withdrawal",
    withdrawalReceivedMail: "An acknowledgement with this information has just been sent to you by e-mail.",
    withdrawalReturnTitle: "How to send the items back",
  },
  de: {
    brand: "Resell Lausanne",
    pageTitle: "Resell Lausanne",
    pageSubtitle: "",
    steps: { order: "1. Bestellung", products: "2. Artikel", confirm: "3. Bestätigen" },
    langLabel: "Sprache",
    orderNumberLabel: "Bestellnummer",
    orderNumberHint: "Nur # und Ziffern. Beispiel: #6141",
    orderNumberPlaceholder: "6141",
    orderNumberInvalid: "Falsches Format. So schreiben: #6141",
    emailLabel: "Ihre Bestell-E-Mail",
    emailHint: "Dieselbe E-Mail wie beim Kauf.",
    emailPlaceholder: "beispiel@email.com",
    emailInvalid: "Ungültige E-Mail. Bitte prüfen.",
    continue: "Weiter",
    checking: "Prüfung…",
    back: "Zurück",
    promoBanner: "Umtausch oder Guthaben: +CHF 10 extra auf Ihr Guthaben und gratis Retourenlabel.",
    entryRulesTitle: "Umtausch und Retoure, kurz erklärt",
    entryRules: [
      { tone: "green", text: "Umtausch oder Guthaben: Retourenlabel geschenkt, plus CHF 10 extra auf das Guthaben." },
      { tone: "red", text: "Rückerstattung auf Ihre Karte: voller Betrag, aber das Retourenlabel geht zu Ihren Lasten (ca. CHF 7 bei der Post)." },
      { tone: "neutral", text: "Innert 14 Tagen nach Lieferung, ungetragen, in der Originalbox." },
      { tone: "neutral", text: "Falscher Artikel oder Defekt? Geht auf uns, Label geschenkt, prioritäre Bearbeitung." },
    ],
    productsTitle: "Welcher Artikel ist betroffen?",
    productsHint: "Produkt(e) ankreuzen.",
    noEligibleProducts: "Keine rückgabefähigen Artikel für diese Bestellung.",
    excludedTitle: "Nicht rückgabefähige Artikel",
    excludedSaleOrPromo: "Sale-/Promo-Artikel (Streichpreis) — Online-Retoure nicht möglich.",
    excludedFinalSale: "Luxus-Artikel: vom Umtausch und von der Rückgabe ausgeschlossen.",
    excludedPriceOverLimit: "Artikel über CHF 650 — Online-Retoure nicht möglich.",
    returnPolicyExcluded:
      "Kein Artikel dieser Bestellung kann zurückgegeben werden: Luxus-Artikel sind vom Umtausch ausgeschlossen.",
    euNoExchange:
      "Lieferung in die Europäische Union: Wir bieten keinen Umtausch an, da die neue Grösse erneut durch den Zoll ginge. Senden Sie den Artikel gegen Rückerstattung zurück und bestellen Sie anschliessend die gewünschte Grösse.",
    quantity: "Menge",
    max: "max",
    orderedSizeLabel: "Grösse",
    reasonLabel: "Warum diese Retoure?",
    reasons: REASONS_DE,
    commentLabel: "Bemerkung",
    commentHint: "Optional",
    commentPlaceholder: "z. B. zu klein, zu gross…",
    consentLabel:
      "Ich habe die Retourenbedingungen gelesen und akzeptiere den Online-Retourenprozess.",
    consentRequiredError: "Sie müssen die Retourenbedingungen akzeptieren, um fortzufahren.",
    policyLinkLabel: "FAQ zu Retouren ansehen",
    policyLinkHref: "https://www.resell-lausanne.ch/de/pages/faq?category=echanges-et-retours",
    returnWindowExpired:
      "Die 14-Tage-Retourenfrist nach Lieferung ist für diese Bestellung abgelaufen.",
    validateReturn: "Retoure bestätigen",
    validating: "Wird gesendet…",
    selectOneProduct: "Bitte mindestens einen Artikel wählen.",
    successTitle: "Ihre Retoure ist erfasst",
    successBody: "Nächster Schritt: Folgen Sie der Bestätigungs-E-Mail.",
    successNextTitle: "Was jetzt tun?",
    successNext: [
      "Warten Sie auf unsere Bestätigungs-E-Mail (1 bis 2 Werktage): Sie enthält Ihr Retourenlabel der Post: vorbezahlt, falls Sie das Guthaben gewählt haben, am Schalter zu bezahlen bei einer Rückerstattung auf Ihr Zahlungsmittel. Vorher nichts senden.",
      "Paar ungetragen in der Originalbox mit allem Zubehör aufbewahren.",
      "Paket bei der Post abgeben. Guthaben: nichts zu zahlen. Kartenrückerstattung: Sie zahlen den Versand am Schalter.",
      "Sobald das Paar geprüft ist, geht Ihre Rückerstattung oder Ihr Guthaben (+CHF 10 extra) raus.",
    ],
    downloadLabel: "PDF-Label herunterladen",
    tracking: "Sendungsnummer",
    anotherRequest: "Weitere Retoure starten",
    lookupFailed:
      "Bestellung nicht gefunden. Nummer (#6141) und exakte Kauf-E-Mail prüfen.",
    orderHelpTitle: "Wo finde ich meine Bestellnummer?",
    orderHelpIntro: "Die Nummer beginnt immer mit #. Beispiel: #6141",
    orderHelpItems: [
      "In der Bestellbestätigung per E-Mail.",
      "Im Kundenkonto > Meine Bestellungen.",
      "Auf der PDF-Rechnung per E-Mail.",
    ],
    pathTitle: "Was möchten Sie tun?",
    pathReturnTitle: "Geld zurück",
    pathReturnHint: "Guthaben oder Rückerstattung auf Ihre Karte.",
    pathReturnBadgeCredit: "Guthaben: +CHF 10 extra, Label geschenkt",
    pathReturnBadgeCard: "Karte: Label zu Ihren Lasten (ca. CHF 7)",
    pathReturnBadgeCreditEu: "Guthaben: +CHF 10 extra",
    pathExchangeTitle: "Paar tauschen",
    pathExchangeHint: "Andere Grösse oder anderes Modell — wir kümmern uns um den Rest.",
    pathExchangeBadge: "Retourenlabel geschenkt",
    exchangeModeTitle: "Was möchten Sie stattdessen?",
    exchangeModeSize: "Eine andere Grösse",
    exchangeModeOther: "Ein anderes Paar",
    catalogSearchLabel: "Im Shop suchen",
    catalogSearchPlaceholder: "Dunk, Samba, Jordan…",
    catalogSearchEmpty: "Kein Paar auf Lager für diese Suche.",
    catalogSearchLoading: "Suche…",
    catalogBrowseLabel: "Verfügbare Paare",
    catalogResultsLabel: "Ergebnisse",
    catalogPickSize: "Grösse wählen",
    replacementLabel: "Grössen nahe Ihrer",
    replacementLoading: "Grössen laden…",
    replacementNone: "Keine Variante online verfügbar.",
    replacementNoneOutOfStock:
      "Andere Grössen dieses Modells sind für einen Online-Umtausch nicht auf Lager.",
    exchangeMultiQtyHint:
      "Mehrere Paare in dieser Zeile: eine Ersatzgrösse gilt für alle zurückgesendeten Stück.",
    replacementPickRequired: "Ersatz pro Artikel wählen.",
    exchangePriceDiffDue: "Zu zahlen: CHF {amount}",
    payExchangeDiff: "Differenz bezahlen (sichere Zahlung)",
    validateExchange: "Umtausch bestätigen",
    successTitleExchange: "Umtausch-Anfrage erhalten",
    successBodyExchange:
      "Danke — Ihre Anfrage ist erfasst. Sie erhalten eine E-Mail mit den nächsten Schritten.",
    successNextExchange: [
      "E-Mail beachten: Ihr vorbezahltes Retourenlabel und die Anleitung sind unterwegs.",
      "Paar ungetragen in der Originalbox verpacken.",
      "Paket bei der Post abgeben — nichts zu zahlen, das Label geht auf uns.",
      "Sobald das Paar geprüft ist, geht Ihr neues Paar raus.",
    ],
    exchangePayBeforeLabelTitle: "Umtausch-Anfrage erfasst",
    exchangePayBeforeLabelBody:
      "Danke — Sie erhalten eine separate E-Mail mit den Zahlungsinformationen. Für eine prioritäre Bearbeitung können Sie die Zahlung direkt auf dieser Seite abschliessen. Bitte beachten Sie: Das vorbezahlte Retourenlabel erhalten Sie erst nach Zahlung der Differenz.",
    exchangePayBeforeLabelContact:
      "Bei Fragen kontaktieren Sie uns per E-Mail mit Ihrer Retourenreferenz:",
    exchangeContactEmail: "contact@resell-lausanne.ch",
    exchangePayBeforeLabelAfterPay:
      "Nach bestätigter Zahlung erhalten Sie per E-Mail das vorbezahlte Retourenlabel und die Anweisungen.",
    exchangePayBeforeLabelNext: [
      "Nach bestätigter Zahlung erhalten Sie per E-Mail das vorbezahlte Retourenlabel und die Anweisungen.",
    ],
    successAcceptedBody:
      "Ihre Rücksendung ist genehmigt. Ihr Retourenlabel finden Sie unten und in der E-Mail, die wir Ihnen soeben gesendet haben, mit allen Anweisungen. Die Rückerstattung oder das Guthaben folgt, sobald das Paket bei uns eingetroffen und geprüft ist.",
    successRequestReceivedTitle: "Anfrage erhalten",
    successRequestReceivedBody:
      "Ihre Anfrage ist registriert. Wir prüfen sie (meist in 1 bis 2 Werktagen), danach erhalten Sie Ihr Retourenlabel und die Anleitung per E-Mail. Vorher bitte nichts senden.",
    successRequestReceivedBodyEu:
      "Ihre Anfrage ist registriert. Wir prüfen sie (meist in 1 bis 2 Werktagen), danach erhalten Sie die Anleitung für die Rücksendung per E-Mail. Vorher bitte nichts senden.",
    successEmailHint: "Posteingang und Spam prüfen.",
    successPayEmailHint: "",
    exchangeCreditDue: "Guthaben nach Kontrolle: CHF {amount}",
    problemTitle: "Das tut uns leid — wir regeln das schnell.",
    problemBody:
      "Das geht auf uns: Das Retourenlabel ist geschenkt und Ihr Fall wird prioritär behandelt.",
    problemBodyEu: "Das geht auf uns: Ihr Fall wird prioritär behandelt.",
    problemPhotoHint:
      "Zur Beschleunigung: Antworten Sie auf die Bestätigungs-E-Mail mit 2–3 Fotos des Problems (Paar und Box).",
    problemPrefTitle: "Was möchten Sie lieber?",
    problemPrefReplacement: "Das richtige Paar erhalten (empfohlen)",
    problemPrefRefund: "Geld zurück",
    problemSuccessHint:
      "Zur Beschleunigung: Antworten Sie auf unsere Bestätigungs-E-Mail mit 2–3 Fotos des Problems (Paar und Box).",
    confirmSummaryTitle: "Zusammenfassung",
    confirmEditProducts: "Ändern",
    confirmReason: "Grund",
    confirmReplacement: "Ersatz",
    confirmExchangeForSize: "Umtausch für Grösse {size}",
    confirmPathReturn: "Retoure",
    confirmPathExchange: "Umtausch",
    priceDiffSame: "Gleicher Preis",
    priceDiffPlus: "+ CHF {amount}",
    priceDiffMinus: "− CHF {amount}",
    confirmMoneyTitle: "Preisdifferenz",
    confirmAmountDue: "CHF {amount}",
    confirmAmountSave: "Ersparnis CHF {amount}",
    confirmAmountEven: "CHF 0.00",
    confirmPayBeforeShip: "Kein Label / Versand vor Zahlung der Differenz.",
    confirmRefundOriginal:
      "CHF {amount} Rückerstattung auf die ursprüngliche Zahlung (Differenz ≤ CHF 50).",
    confirmRefundStoreCredit: "CHF {amount} Store-Guthaben (Differenz > CHF 50).",
    confirmRefundRuleHint:
      "Differenz ≤ CHF 50 → Rückerstattung auf Originalzahlung. Darüber → Store-Guthaben.",
    confirmReturnRefundTitle: "Betrag nach Kontrolle",
    confirmReturnRefundAmount: "Geschätzter Betrag: CHF {amount}",
    refundChoiceTitle: "Wie möchten Sie das Geld zurück?",
    refundChoiceRequired: "Guthaben oder Rückerstattung wählen.",
    refundChoiceCredit: "Guthaben: CHF {amount}",
    refundChoiceCreditBadge: "+CHF 10 extra · Retourenlabel geschenkt",
    refundChoiceCard: "Rückerstattung Karte / TWINT: CHF {amount}",
    refundChoiceCardBadge: "Retourenlabel zu Ihren Lasten (ca. CHF 7 bei der Post)",
    refundChoiceCardEu: "Volle Rückerstattung Karte / TWINT: CHF {amount} (plus Standardversand, wenn Sie die gesamte Bestellung widerrufen)",
    refundChoiceCreditBadgeEu: "+CHF 10 extra",
    refundChoiceCardBadgeEu: "Rücksendekosten zu Ihren Lasten",
    refundChoiceCreditShort: "Guthaben",
    refundChoiceCardShort: "Kartenrückerstattung",
    returnAlreadyInProgress: "Für diese Bestellung läuft bereits eine Rückgabe. Prüfen Sie Ihre E-Mails oder schreiben Sie uns: contact@resell-lausanne.ch",
    withdrawalEntryTitle: "Vertrag widerrufen",
    withdrawalEntryHint: "Geben Sie Ihre Bestellnummer und die beim Kauf verwendete E-Mail-Adresse ein: Danach wählen Sie die betroffenen Artikel und bestätigen Ihren Widerruf.",
    withdrawalConfirm: "Widerruf bestätigen",
    withdrawalNotice:
      "Mit einem Klick auf «Widerruf bestätigen» erklären Sie den Widerruf des Vertrags für die ausgewählten Artikel. Sie erhalten eine Eingangsbestätigung per E-Mail, mit Datum und Uhrzeit. Die Rückerstattung umfasst die Artikel und, wenn Sie die gesamte Bestellung widerrufen, die Kosten der Standardlieferung. Die Kosten der Rücksendung tragen Sie.",
    withdrawalReceivedTitle: "Widerruf eingegangen",
    withdrawalReceivedBody:
      "Wir haben Ihren Widerruf {at} erhalten.",
    withdrawalReceivedItems: "Vom Widerruf betroffene Artikel",
    withdrawalReceivedMail: "Eine Eingangsbestätigung mit diesen Angaben wurde Ihnen soeben per E-Mail gesendet.",
    withdrawalReturnTitle: "So senden Sie die Artikel zurück",
  },
};

/**
 * Fills "{amount}" in a text. The texts are written for a Swiss order ("CHF {amount}"): on an order paid in another
 * currency (EUR in the EU) the code written right before the amount becomes the order's. A CHF order gets the text
 * exactly as written, and a rule stated in CHF elsewhere in the text (the CHF 10 bonus, "≤ CHF 50") is left alone.
 */
export function fillAmount(template: string, amount: number, currency?: string | null): string {
  const code = String(currency ?? "").trim().toUpperCase() || "CHF";
  return template.replace("CHF {amount}", `${code} {amount}`).replace("{amount}", amount.toFixed(2));
}

/** The portal texts that depend on where the order was delivered. Null: the line is not shown. */
export type DeliveryCopy = {
  promoBanner: string | null;
  pathExchangeBadge: string | null;
  pathReturnBadgeCredit: string;
  pathReturnBadgeCard: string;
  problemBody: string;
  successRequestReceivedBody: string;
  successNext: string[] | null;
  successNextExchange: string[] | null;
};

/**
 * Once the order is known to be delivered in the EU: the Post labels only work from Switzerland and Liechtenstein, so
 * nothing shown promises a label, a Post counter or "about CHF 7". A Swiss order gets its texts as they are.
 */
export function deliveryCopy(copy: ReturnsCopy, euDelivery: boolean): DeliveryCopy {
  if (!euDelivery) {
    return {
      promoBanner: copy.promoBanner,
      pathExchangeBadge: copy.pathExchangeBadge,
      pathReturnBadgeCredit: copy.pathReturnBadgeCredit,
      pathReturnBadgeCard: copy.pathReturnBadgeCard,
      problemBody: copy.problemBody,
      successRequestReceivedBody: copy.successRequestReceivedBody,
      successNext: copy.successNext,
      successNextExchange: copy.successNextExchange,
    };
  }
  return {
    promoBanner: null,
    pathExchangeBadge: null,
    pathReturnBadgeCredit: copy.pathReturnBadgeCreditEu,
    pathReturnBadgeCard: copy.refundChoiceCardBadgeEu,
    problemBody: copy.problemBodyEu,
    successRequestReceivedBody: copy.successRequestReceivedBodyEu,
    successNext: null,
    successNextExchange: null,
  };
}

/**
 * The consent box ("I accept the return conditions") gates every request but an EU withdrawal: a right given by the
 * law is not tied to accepting conditions, the button alone confirms it.
 */
export const consentNeeded = (euWithdrawal: boolean): boolean => !euWithdrawal;

export const RETURNS_LOCALES: ReturnsLocale[] = ["fr", "en", "de"];

export function isReturnsLocale(value: string): value is ReturnsLocale {
  return RETURNS_LOCALES.includes(value as ReturnsLocale);
}

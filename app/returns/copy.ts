export type ReturnsLocale = "fr" | "en" | "de";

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
  productsTitle: string;
  productsHint: string;
  noEligibleProducts: string;
  excludedTitle: string;
  excludedSaleOrPromo: string;
  excludedPriceOverLimit: string;
  returnPolicyExcluded: string;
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
  pathExchangeTitle: string;
  pathExchangeHint: string;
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
  successEmailHint: string;
  successPayEmailHint: string;
  exchangeCreditDue: string;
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
  refundChoiceCard: string;
  refundChoiceCardEu: string;
  refundChoiceCreditShort: string;
  refundChoiceCardShort: string;
  returnAlreadyInProgress: string;
  rulesTitle: string;
  rulesReturn: string[];
  rulesReturnEu: string[];
  rulesExchange: string[];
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
  SIZE_TOO_SMALL: "Groesse war zu klein",
  SIZE_TOO_LARGE: "Groesse war zu gross",
  UNWANTED: "Meinung geaendert",
  NOT_AS_DESCRIBED: "Artikel nicht wie beschrieben",
  WRONG_ITEM: "Falscher Artikel erhalten",
  DEFECTIVE: "Beschaedigt oder defekt",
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
    orderNumberLabel: "Numero de commande",
    orderNumberHint: "Seulement le # suivi de chiffres. Exemple : #6141",
    orderNumberPlaceholder: "6141",
    orderNumberInvalid: "Format incorrect. Ecrivez comme ceci : #6141",
    emailLabel: "Votre e-mail de commande",
    emailHint: "Le meme e-mail que lors de l'achat.",
    emailPlaceholder: "exemple@email.com",
    emailInvalid: "E-mail invalide. Verifiez l'orthographe.",
    continue: "Continuer",
    checking: "Verification en cours...",
    back: "Retour",
    productsTitle: "Quel article voulez-vous retourner ?",
    productsHint: "Cochez le ou les produits concernés.",
    noEligibleProducts: "Aucun article disponible pour un retour sur cette commande.",
    excludedTitle: "Articles non eligibles au retour",
    excludedSaleOrPromo:
      "Article Soldes / promo (prix barre) — retour non accepte en ligne.",
    excludedPriceOverLimit: "Article a plus de CHF 650.– — retour non accepte en ligne.",
    returnPolicyExcluded:
      "Aucun article de cette commande n'est eligible au retour en ligne (Soldes/promo ou prix > CHF 650).",
    quantity: "Quantite",
    max: "max",
    orderedSizeLabel: "Taille",
    reasonLabel: "Pourquoi retournez-vous ?",
    reasons: REASONS_FR,
    commentLabel: "Remarque",
    commentHint: "Facultatif",
    commentPlaceholder: "Ex. trop petit, trop grand…",
    consentLabel:
      "J'ai pris connaissance des conditions de retour et j'accepte de suivre la procedure en ligne.",
    consentRequiredError: "Vous devez accepter les conditions de retour pour continuer.",
    policyLinkLabel: "Voir les conditions de retour",
    policyLinkHref: "https://www.resell-lausanne.ch/pages/faq?category=echanges-et-retours",
    returnWindowExpired:
      "Le delai de retour de 14 jours apres livraison est depasse pour cette commande.",
    validateReturn: "Valider mon retour",
    validating: "Envoi en cours...",
    selectOneProduct: "Cochez au moins un article.",
    successTitle: "Votre retour est enregistre",
    successBody: "Prochaine etape : imprimez l'etiquette, emballez l'article, allez a la Poste.",
    successNextTitle: "Que faire maintenant ?",
    successNext: [
      "Attendez notre e-mail d'acceptation : il contient l'adresse de retour et les instructions. N'envoyez rien avant.",
      "Mettez l'article dans sa boite d'origine, non porte, avec tous ses accessoires.",
      "A la Poste, payez l'etiquette de retour sur place (a votre charge). Tout est deja ecrit dans l'e-mail.",
      "Apres controle de l'article, vous recevez votre remboursement ou votre avoir, selon votre choix.",
    ],
    downloadLabel: "Telecharger l'etiquette PDF",
    tracking: "Numero de suivi",
    anotherRequest: "Faire un autre retour",
    lookupFailed:
      "Commande introuvable. Verifiez le numero (#6141) et l'e-mail exact de l'achat.",
    orderHelpTitle: "Ou trouver mon numero de commande ?",
    orderHelpIntro: "Le numero commence toujours par #. Exemple : #6141",
    orderHelpItems: [
      "Dans l'e-mail de confirmation d'achat.",
      "Dans votre compte client > Mes commandes.",
      "Sur la facture PDF recue par e-mail.",
    ],
    pathTitle: "Que voulez-vous faire ?",
    pathReturnTitle: "Retour",
    pathReturnHint: "Renvoyer l'article : remboursement ou avoir apres controle.",
    pathExchangeTitle: "Échange",
    pathExchangeHint: "Meme modele, autre variante en stock sur le site.",
    replacementLabel: "Nouvelle variante",
    replacementLoading: "Chargement des tailles…",
    replacementNone: "Aucune variante disponible pour un echange en ligne.",
    replacementNoneOutOfStock:
      "Les autres tailles de ce modele sont en rupture de stock pour un echange en ligne.",
    exchangeMultiQtyHint:
      "Plusieurs paires sur cette ligne : une seule nouvelle taille s'appliquera a toutes les quantites retournees.",
    replacementPickRequired: "Choisissez une variante de remplacement pour chaque article.",
    exchangePriceDiffDue: "Différence à régler : CHF {amount}",
    payExchangeDiff: "Payer la différence (lien sécurisé)",
    validateExchange: "Valider mon échange",
    successTitleExchange: "Demande d'echange prise en compte",
    successBodyExchange:
      "Merci. Votre demande est enregistree. Vous allez recevoir un e-mail avec la suite.",
    successNextExchange: [
      "Surveillez votre e-mail : nous vous envoyons l'adresse de retour et les instructions.",
      "Emballez la paire dans sa boite d'origine.",
      "A la Poste, payez l'etiquette de retour sur place (a votre charge).",
      "Apres controle, nous envoyons le remplacement.",
    ],
    exchangePayBeforeLabelTitle: "Demande d'échange enregistrée",
    exchangePayBeforeLabelBody:
      "Merci, vous recevrez un e-mail avec les informations de paiement séparément. Si vous voulez un traitement prioritaire de votre commande, vous pouvez finaliser le paiement directement sur cette page. Veuillez noter que vous ne recevrez l'étiquette pour renvoyer la paire uniquement après le paiement de la différence.",
    exchangePayBeforeLabelContact:
      "Si vous avez des questions, contactez-nous par e-mail avec la référence du retour :",
    exchangeContactEmail: "contact@resell-lausanne.ch",
    exchangePayBeforeLabelAfterPay:
      "Une fois le paiement validé, vous recevrez par e-mail l'étiquette pour renvoyer la paire et les instructions.",
    exchangePayBeforeLabelNext: [
      "Une fois le paiement validé, vous recevrez par e-mail l'étiquette pour renvoyer la paire et les instructions.",
    ],
    successRequestReceivedTitle: "Demande prise en compte",
    successRequestReceivedBody:
      "Votre demande est enregistree. Nous la validons (en general sous 1 a 2 jours ouvres) puis vous recevez par e-mail l'adresse de retour et les instructions. N'envoyez rien avant notre accord.",
    successEmailHint: "Verifiez votre boite mail (et les spams).",
    successPayEmailHint: "",
    exchangeCreditDue: "Avoir prevu apres controle : CHF {amount}",
    confirmSummaryTitle: "Recapitulatif",
    confirmEditProducts: "Modifier",
    confirmReason: "Motif",
    confirmReplacement: "Remplacement",
    confirmExchangeForSize: "Echange pour la {size}",
    confirmPathReturn: "Retour",
    confirmPathExchange: "Echange",
    priceDiffSame: "Même prix",
    priceDiffPlus: "+ CHF {amount}",
    priceDiffMinus: "− CHF {amount}",
    confirmMoneyTitle: "Différence de prix",
    confirmAmountDue: "CHF {amount}",
    confirmAmountSave: "Économie CHF {amount}",
    confirmAmountEven: "CHF 0.00",
    confirmPayBeforeShip:
      "Pas d'expedition / etiquette avant reglement de la difference.",
    confirmRefundOriginal:
      "Remboursement de CHF {amount} sur votre moyen de paiement initial (ecart ≤ CHF 50).",
    confirmRefundStoreCredit:
      "Avoir magasin de CHF {amount} (ecart > CHF 50).",
    confirmRefundRuleHint:
      "Ecart ≤ CHF 50 → remboursement sur le moyen de paiement d'origine. Au-dela → avoir magasin.",
    confirmReturnRefundTitle: "Montant apres controle",
    confirmReturnRefundAmount: "Montant estime : CHF {amount}",
    refundChoiceTitle: "Comment voulez-vous etre rembourse ?",
    refundChoiceRequired: "Choisissez avoir magasin ou remboursement.",
    refundChoiceCredit: "Avoir magasin : CHF {amount} (5 % offerts en plus)",
    refundChoiceCard: "Remboursement sur votre moyen de paiement : CHF {amount} (5 % de frais de retour deduits)",
    refundChoiceCardEu: "Remboursement integral sur votre moyen de paiement : CHF {amount} (livraison standard incluse)",
    refundChoiceCreditShort: "Avoir magasin",
    refundChoiceCardShort: "Remboursement",
    returnAlreadyInProgress: "Un retour est deja en cours pour cette commande. Verifiez vos e-mails ou ecrivez-nous : contact@resell-lausanne.ch",
    rulesTitle: "A savoir avant de valider",
    rulesReturn: [
      "Retour possible dans les 14 jours apres livraison, article non porte, dans sa boite d'origine.",
      "Avoir magasin : 5 % offerts en plus. Remboursement sur votre moyen de paiement : 5 % de frais de retour deduits.",
      "L'etiquette de retour est a votre charge : vous la payez a la Poste, tout est deja ecrit dans notre e-mail.",
      "N'envoyez rien avant notre e-mail d'acceptation. Il contient l'adresse de retour.",
      "Le remboursement ou l'avoir part apres controle de l'article.",
    ],
    rulesReturnEu: [
      "Retour possible dans les 14 jours apres reception, article non porte, dans sa boite d'origine.",
      "Remboursement integral sur votre moyen de paiement (livraison standard incluse), sans frais. Vous pouvez aussi choisir un avoir magasin avec 5 % offerts en plus.",
      "Les frais d'envoi du retour sont a votre charge : vous payez l'etiquette a la Poste, tout est deja ecrit dans notre e-mail.",
      "N'envoyez rien avant notre e-mail d'acceptation. Il contient l'adresse de retour.",
      "Le remboursement ou l'avoir part apres controle de l'article.",
    ],
    rulesExchange: [
      "Echange possible dans les 14 jours apres livraison, article non porte, dans sa boite d'origine.",
      "L'etiquette de retour est a votre charge : vous la payez a la Poste.",
      "Si le nouvel article est plus cher, vous reglez la difference avant l'envoi du remplacement.",
    ],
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
    productsTitle: "Which item do you want to return?",
    productsHint: "Tick the product(s) concerned.",
    noEligibleProducts: "No returnable items found for this order.",
    excludedTitle: "Items not eligible for return",
    excludedSaleOrPromo: "Sale / promo item (compare-at price) — online return not accepted.",
    excludedPriceOverLimit: "Item over CHF 650 — online return not accepted.",
    returnPolicyExcluded:
      "No item on this order is eligible for an online return (sale/promo or price over CHF 650).",
    quantity: "Quantity",
    max: "max",
    orderedSizeLabel: "Size",
    reasonLabel: "Why are you returning?",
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
    successBody: "Next: print the label, pack the item, go to the Post Office.",
    successNextTitle: "What to do now?",
    successNext: [
      "Wait for our acceptance e-mail: it has the return address and the instructions. Do not send anything before.",
      "Put the item back in its original box, unworn, with all accessories.",
      "At the Post Office, pay the return label on the spot (at your cost). Everything is already written in the e-mail.",
      "After we check the item, you receive your refund or store credit, as you chose.",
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
    pathTitle: "What do you want to do?",
    pathReturnTitle: "Return",
    pathReturnHint: "Send the item back: refund or store credit after inspection.",
    pathExchangeTitle: "Exchange",
    pathExchangeHint: "Same product, another in-stock variant.",
    replacementLabel: "New variant",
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
      "Watch your e-mail: we send you the return address and instructions.",
      "Pack the pair in its original box.",
      "At the Post Office, pay the return label on the spot (at your cost).",
      "After inspection, we send the replacement.",
    ],
    exchangePayBeforeLabelTitle: "Exchange request registered",
    exchangePayBeforeLabelBody:
      "Thank you — you will receive a separate email with the payment details. For priority processing, you can complete payment directly on this page. Please note: you will only receive the return label after the price difference is paid.",
    exchangePayBeforeLabelContact:
      "If you have questions, email us with your return reference:",
    exchangeContactEmail: "contact@resell-lausanne.ch",
    exchangePayBeforeLabelAfterPay:
      "Once payment is confirmed, you will receive the return label and instructions by email.",
    exchangePayBeforeLabelNext: [
      "Once payment is confirmed, you will receive the return label and instructions by email.",
    ],
    successRequestReceivedTitle: "Request received",
    successRequestReceivedBody:
      "Your request is registered. We review it (usually within 1 to 2 working days), then you receive the return address and instructions by e-mail. Do not send anything before we agree.",
    successEmailHint: "Check your inbox (and spam).",
    successPayEmailHint: "",
    exchangeCreditDue: "Store credit after inspection: CHF {amount}",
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
    refundChoiceCredit: "Store credit: CHF {amount} (5 % extra on top)",
    refundChoiceCard: "Refund to your payment method: CHF {amount} (5 % return fee deducted)",
    refundChoiceCardEu: "Full refund to your payment method: CHF {amount} (standard delivery included)",
    refundChoiceCreditShort: "Store credit",
    refundChoiceCardShort: "Refund",
    returnAlreadyInProgress: "A return is already in progress for this order. Check your e-mail or write to us: contact@resell-lausanne.ch",
    rulesTitle: "Good to know before you confirm",
    rulesReturn: [
      "Returns accepted within 14 days after delivery, unworn, in the original box.",
      "Store credit: 5 % extra on top. Refund to your payment method: 5 % return fee deducted.",
      "The return label is at your cost: you pay it at the Post Office, everything is already written in our e-mail.",
      "Do not send anything before our acceptance e-mail. It has the return address.",
      "Your refund or credit is issued after we check the item.",
    ],
    rulesReturnEu: [
      "Returns accepted within 14 days after receipt, unworn, in the original box.",
      "Full refund to your payment method (standard delivery included), no fee. You can also take store credit with 5 % extra on top.",
      "Return shipping is at your cost: you pay the label at the Post Office, everything is already written in our e-mail.",
      "Do not send anything before our acceptance e-mail. It has the return address.",
      "Your refund or credit is issued after we check the item.",
    ],
    rulesExchange: [
      "Exchanges accepted within 14 days after delivery, unworn, in the original box.",
      "The return label is at your cost: you pay it at the Post Office.",
      "If the new item costs more, you pay the difference before the replacement ships.",
    ],
  },
  de: {
    brand: "Resell Lausanne",
    pageTitle: "Resell Lausanne",
    pageSubtitle: "",
    steps: { order: "1. Bestellung", products: "2. Artikel", confirm: "3. Bestaetigen" },
    langLabel: "Sprache",
    orderNumberLabel: "Bestellnummer",
    orderNumberHint: "Nur # und Ziffern. Beispiel: #6141",
    orderNumberPlaceholder: "6141",
    orderNumberInvalid: "Falsches Format. So schreiben: #6141",
    emailLabel: "Ihre Bestell-E-Mail",
    emailHint: "Dieselbe E-Mail wie beim Kauf.",
    emailPlaceholder: "beispiel@email.com",
    emailInvalid: "Ungueltige E-Mail. Bitte pruefen.",
    continue: "Weiter",
    checking: "Pruefung...",
    back: "Zurueck",
    productsTitle: "Welchen Artikel wollen Sie zuruecksenden?",
    productsHint: "Produkt(e) ankreuzen.",
    noEligibleProducts: "Keine rueckgabefaehigen Artikel fuer diese Bestellung.",
    excludedTitle: "Nicht rueckgabefaehige Artikel",
    excludedSaleOrPromo: "Sale-/Promo-Artikel (Streichpreis) — Online-Retoure nicht moeglich.",
    excludedPriceOverLimit: "Artikel ueber CHF 650 — Online-Retoure nicht moeglich.",
    returnPolicyExcluded:
      "Kein Artikel dieser Bestellung ist online rueckgabefaehig (Sale/Promo oder Preis > CHF 650).",
    quantity: "Menge",
    max: "max",
    orderedSizeLabel: "Groesse",
    reasonLabel: "Warum senden Sie zurueck?",
    reasons: REASONS_DE,
    commentLabel: "Bemerkung",
    commentHint: "Optional",
    commentPlaceholder: "z. B. zu klein, zu gross…",
    consentLabel:
      "Ich habe die Retourenbedingungen gelesen und akzeptiere den Online-Retourenprozess.",
    consentRequiredError: "Sie muessen die Retourenbedingungen akzeptieren, um fortzufahren.",
    policyLinkLabel: "FAQ zu Retouren ansehen",
    policyLinkHref: "https://www.resell-lausanne.ch/de/pages/faq?category=echanges-et-retours",
    returnWindowExpired:
      "Die 14-Tage-Retourenfrist nach Lieferung ist fuer diese Bestellung abgelaufen.",
    validateReturn: "Retoure bestaetigen",
    validating: "Wird gesendet...",
    selectOneProduct: "Bitte mindestens einen Artikel waehlen.",
    successTitle: "Ihre Retoure ist erfasst",
    successBody: "Naechster Schritt: Label drucken, Artikel verpacken, zur Post gehen.",
    successNextTitle: "Was jetzt tun?",
    successNext: [
      "Warten Sie auf unsere Bestaetigungs-E-Mail: Sie enthaelt die Rueckadresse und die Anleitung. Vorher nichts senden.",
      "Artikel ungetragen in der Originalbox mit allem Zubehoer verpacken.",
      "Bei der Post das Rueckporto vor Ort bezahlen (zu Ihren Lasten). Alles ist in der E-Mail schon vorbereitet.",
      "Nach der Pruefung erhalten Sie Rueckerstattung oder Guthaben, wie gewaehlt.",
    ],
    downloadLabel: "PDF-Label herunterladen",
    tracking: "Sendungsnummer",
    anotherRequest: "Weitere Retoure starten",
    lookupFailed:
      "Bestellung nicht gefunden. Nummer (#6141) und exakte Kauf-E-Mail pruefen.",
    orderHelpTitle: "Wo finde ich meine Bestellnummer?",
    orderHelpIntro: "Die Nummer beginnt immer mit #. Beispiel: #6141",
    orderHelpItems: [
      "In der Bestellbestaetigung per E-Mail.",
      "Im Kundenkonto > Meine Bestellungen.",
      "Auf der PDF-Rechnung per E-Mail.",
    ],
    pathTitle: "Was moechten Sie tun?",
    pathReturnTitle: "Retoure",
    pathReturnHint: "Artikel zurueck: Rueckerstattung oder Guthaben nach Kontrolle.",
    pathExchangeTitle: "Umtausch",
    pathExchangeHint: "Gleiches Produkt, andere Variante.",
    replacementLabel: "Neue Variante",
    replacementLoading: "Groessen laden…",
    replacementNone: "Keine Variante online verfuegbar.",
    replacementNoneOutOfStock:
      "Andere Groessen dieses Modells sind fuer einen Online-Umtausch nicht auf Lager.",
    exchangeMultiQtyHint:
      "Mehrere Paare in dieser Zeile: eine Ersatzgroesse gilt fuer alle zurueckgesendeten Stueck.",
    replacementPickRequired: "Ersatz pro Artikel waehlen.",
    exchangePriceDiffDue: "Zu zahlen: CHF {amount}",
    payExchangeDiff: "Differenz bezahlen (sichere Zahlung)",
    validateExchange: "Umtausch bestaetigen",
    successTitleExchange: "Umtausch-Anfrage erhalten",
    successBodyExchange:
      "Danke — Ihre Anfrage ist erfasst. Sie erhalten eine E-Mail mit den naechsten Schritten.",
    successNextExchange: [
      "E-Mail beachten: Wir senden Rueckadresse und Anleitung.",
      "Paar in der Originalbox verpacken.",
      "Bei der Post das Rueckporto vor Ort bezahlen (zu Ihren Lasten).",
      "Nach der Pruefung senden wir den Ersatz.",
    ],
    exchangePayBeforeLabelTitle: "Umtausch-Anfrage erfasst",
    exchangePayBeforeLabelBody:
      "Danke — Sie erhalten eine separate E-Mail mit den Zahlungsinformationen. Fuer eine prioritaere Bearbeitung koennen Sie die Zahlung direkt auf dieser Seite abschliessen. Bitte beachten Sie: Das Retourenlabel erhalten Sie erst nach Zahlung der Differenz.",
    exchangePayBeforeLabelContact:
      "Bei Fragen kontaktieren Sie uns per E-Mail mit Ihrer Retourenreferenz:",
    exchangeContactEmail: "contact@resell-lausanne.ch",
    exchangePayBeforeLabelAfterPay:
      "Nach bestaetigter Zahlung erhalten Sie per E-Mail das Retourenlabel und die Anweisungen.",
    exchangePayBeforeLabelNext: [
      "Nach bestaetigter Zahlung erhalten Sie per E-Mail das Retourenlabel und die Anweisungen.",
    ],
    successRequestReceivedTitle: "Anfrage erhalten",
    successRequestReceivedBody:
      "Ihre Anfrage ist registriert. Wir pruefen sie (meist in 1 bis 2 Werktagen), danach erhalten Sie Rueckadresse und Anleitung per E-Mail. Vorher bitte nichts senden.",
    successEmailHint: "Posteingang und Spam pruefen.",
    successPayEmailHint: "",
    exchangeCreditDue: "Guthaben nach Kontrolle: CHF {amount}",
    confirmSummaryTitle: "Zusammenfassung",
    confirmEditProducts: "Aendern",
    confirmReason: "Grund",
    confirmReplacement: "Ersatz",
    confirmExchangeForSize: "Umtausch fuer Groesse {size}",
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
      "CHF {amount} Rueckerstattung auf die urspruengliche Zahlung (Differenz ≤ CHF 50).",
    confirmRefundStoreCredit: "CHF {amount} Store-Guthaben (Differenz > CHF 50).",
    confirmRefundRuleHint:
      "Differenz ≤ CHF 50 → Rueckerstattung auf Originalzahlung. Darueber → Store-Guthaben.",
    confirmReturnRefundTitle: "Betrag nach Kontrolle",
    confirmReturnRefundAmount: "Geschaetzter Betrag: CHF {amount}",
    refundChoiceTitle: "Wie moechten Sie das Geld zurueck?",
    refundChoiceRequired: "Guthaben oder Rueckerstattung waehlen.",
    refundChoiceCredit: "Guthaben: CHF {amount} (5 % extra obendrauf)",
    refundChoiceCard: "Rueckerstattung auf Ihr Zahlungsmittel: CHF {amount} (5 % Retourengebuehr abgezogen)",
    refundChoiceCardEu: "Volle Rueckerstattung auf Ihr Zahlungsmittel: CHF {amount} (Standardversand inklusive)",
    refundChoiceCreditShort: "Guthaben",
    refundChoiceCardShort: "Rueckerstattung",
    returnAlreadyInProgress: "Fuer diese Bestellung laeuft bereits eine Rueckgabe. Pruefen Sie Ihre E-Mails oder schreiben Sie uns: contact@resell-lausanne.ch",
    rulesTitle: "Wichtig vor der Bestaetigung",
    rulesReturn: [
      "Rueckgabe innerhalb von 14 Tagen nach Lieferung, ungetragen, in der Originalbox.",
      "Guthaben: 5 % extra obendrauf. Rueckerstattung auf Ihr Zahlungsmittel: 5 % Retourengebuehr abgezogen.",
      "Das Rueckporto geht zu Ihren Lasten: Sie bezahlen es bei der Post, alles ist in unserer E-Mail vorbereitet.",
      "Nichts senden vor unserer Bestaetigungs-E-Mail. Sie enthaelt die Rueckadresse.",
      "Rueckerstattung oder Guthaben folgt nach der Pruefung des Artikels.",
    ],
    rulesReturnEu: [
      "Rueckgabe innerhalb von 14 Tagen nach Erhalt, ungetragen, in der Originalbox.",
      "Volle Rueckerstattung auf Ihr Zahlungsmittel (Standardversand inklusive), ohne Gebuehr. Sie koennen auch Guthaben mit 5 % extra waehlen.",
      "Die Ruecksendekosten gehen zu Ihren Lasten: Sie bezahlen das Rueckporto bei der Post, alles ist in unserer E-Mail vorbereitet.",
      "Nichts senden vor unserer Bestaetigungs-E-Mail. Sie enthaelt die Rueckadresse.",
      "Rueckerstattung oder Guthaben folgt nach der Pruefung des Artikels.",
    ],
    rulesExchange: [
      "Umtausch innerhalb von 14 Tagen nach Lieferung, ungetragen, in der Originalbox.",
      "Das Rueckporto geht zu Ihren Lasten: Sie bezahlen es bei der Post.",
      "Ist der neue Artikel teurer, zahlen Sie die Differenz vor dem Versand des Ersatzes.",
    ],
  },
};

export const RETURNS_LOCALES: ReturnsLocale[] = ["fr", "en", "de"];

export function isReturnsLocale(value: string): value is ReturnsLocale {
  return RETURNS_LOCALES.includes(value as ReturnsLocale);
}

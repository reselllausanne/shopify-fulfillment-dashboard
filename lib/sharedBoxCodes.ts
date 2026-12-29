/**
 * Barcodes printed on boxes of several models or sizes: they name no pair. Linked to one of them (« C'est cette
 * paire », or an article created from it), every other box would leave as that one.
 *
 *   192410576678   second label on the boxes of the UGG Lowmel lot: read on 29.12.2026 on 37, 38 and 39 sand, 39 and 40 black
 */
const SHARED = new Set(["192410576678"]);

export const isSharedBoxCode = (code: string | null | undefined): boolean => SHARED.has(String(code ?? "").replace(/\D/g, "").replace(/^0+/, ""));

export const SHARED_BOX_CODE_WORDS = { title: "Ce code est le même sur des boîtes différentes.", detail: "Scanner l'autre code-barres de la boîte." };

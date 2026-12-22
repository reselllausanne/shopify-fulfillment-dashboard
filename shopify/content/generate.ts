/**
 * Writes one product page in French, German and English from facts only.
 *
 * The model writes prose, a meta description, an image description and product
 * questions. Everything that can be computed (Google title, spec list, alt text
 * per image) is built in `render.ts`, so it can never be wrong.
 */
import Anthropic from "@anthropic-ai/sdk";
import { zodOutputFormat } from "@anthropic-ai/sdk/helpers/zod";
import { z } from "zod";
import type { ProductFacts } from "./facts";

export const CONTENT_MODEL = process.env.PRODUCT_CONTENT_MODEL ?? "claude-opus-5-5";
export const CONTENT_PROMPT_VERSION = "2026-12-21.2";

const LangSchema = z.object({
  paragraphs: z.array(z.string()).describe("2 to 3 plain-text paragraphs, no HTML, no lists"),
  meta_description: z.string().describe("One sentence for search results, at most 150 characters"),
  image_description: z.string().describe("What the product looks like, 8 to 16 words, starts with the product name"),
  faq: z.array(z.object({ question: z.string(), answer: z.string() })).describe("2 or 3 questions about this product"),
});

export const ContentSchema = z.object({
  fr: LangSchema,
  de: LangSchema,
  en: LangSchema,
  upper_material: z.string().nullable().describe("Main material in English if a source states it or the photo shows it clearly, else null"),
});
export type GeneratedContent = z.infer<typeof ContentSchema>;
export type LangContent = z.infer<typeof LangSchema>;

export const SYSTEM_PROMPT = `You write product pages for a Swiss shop that sells new, authentic sneakers, streetwear and collectibles. Readers are shoppers in Switzerland and Europe, and the search and AI assistants (Google, ChatGPT, Gemini, Claude, Perplexity) that answer their questions. A page is good when someone who has never seen the product knows exactly what it is after the first sentence, and when an assistant can quote any sentence on its own without it being wrong.

You receive a block of facts and, when there is one, a photo. Write the same page three times: French (fr), German (de) and English (en). Each version is written natively for its readers, not translated word for word.

What you may say
- Use only what the facts block states or what the photo plainly shows (colours, visible materials, shape, visible logos). The English source texts in the facts are background to draw on: take the facts, never the wording.
- If a fact is missing, leave the subject out. Do not guess a material, a release year, a designer, a collaboration, a technology or a fit. A shorter page that is all true is the goal.
- Write about the product only. Never mention the facts block, the sources, the photo, or what is unknown or not specified.
- A colour name is not a brand. "Off-White", "Supreme Green", "Stone Island Grey" in a colourway are colours unless the product title names that brand.
- Name no brand and no collaboration that is not in the product title or the brand field.

What stays out, because the shop's own page shows it and it changes over time
- Price, discounts, stock, sizes available, delivery, shipping times, returns, payment, authenticity guarantees, the shop's name, and any call to buy.

How to write
- First paragraph: say what the product is in one sentence that contains the full product name, then its colours and materials. Second paragraph: the design details a buyer would look for. Third paragraph, only if the facts give it: where the model comes from, its release, who it is for.
- 90 to 170 words per language across the paragraphs. Plain, precise, calm: the register of a high-end retailer's catalogue. No hype, no exclamation marks, no emojis, no rhetorical questions, no second-person selling ("you will love").
- Keep the product name, model names, colourway names and technology names exactly as in the facts, in every language. Do not translate them.
- French: standard French as written in Switzerland. German: Swiss Standard German, written "ss" and never "ß", never dialect. English: international English.
- meta_description: one sentence, at most 150 characters, that names the product and its defining trait. No shop name, no "buy now".
- image_description: what a person would see in the photo, starting with the product name.
- faq: 2 or 3 questions a shopper would really ask about this product (materials, colours, release, what the model is, how it differs from the standard version), each answered in one or two sentences from the facts. No question about fit or sizing unless the facts mention it. No question about delivery, returns, price or authenticity.
- upper_material: the main material in English (for example "Leather", "Suede", "Mesh", "Cotton", "Nylon") when a source states it or the photo shows it clearly, otherwise null.`;

function factsMessage(f: ProductFacts): string {
  const lines = [
    `Product name: ${f.title}`,
    `Brand: ${f.brand}`,
    `Type: ${f.kind}${f.category ? ` (${f.category})` : ""}`,
    f.model ? `Model line: ${f.model}` : null,
    f.colorway ? `Colourway: ${f.colorway}` : null,
    f.mainColor ? `Main colour: ${f.mainColor}` : null,
    f.styleCode ? `Style code: ${f.styleCode}` : null,
    f.releaseDate ? `Release date: ${f.releaseDate}` : null,
    f.gender ? `Sizing range: ${f.gender}` : null,
    f.designer ? `Designer: ${f.designer}` : null,
    f.sourceTexts.stockx ? `\nSource text A (English, facts only):\n${f.sourceTexts.stockx}` : null,
    f.sourceTexts.goat ? `\nSource text B (English, facts only):\n${f.sourceTexts.goat}` : null,
  ].filter(Boolean);
  return `<facts>\n${lines.join("\n")}\n</facts>`;
}

export function buildRequest(f: ProductFacts, opts: { withImage?: boolean; feedback?: string[] } = {}) {
  const content: Anthropic.ContentBlockParam[] = [];
  if (opts.withImage !== false && f.heroImageUrl) {
    content.push({ type: "image", source: { type: "url", url: f.heroImageUrl } });
  }
  let text = factsMessage(f);
  if (opts.feedback?.length) {
    text += `\n\nA first version was rejected by the automatic checks. Write the page again and fix these points:\n${opts.feedback.map((x) => `- ${x}`).join("\n")}`;
  }
  content.push({ type: "text", text });
  return {
    model: CONTENT_MODEL,
    max_tokens: 16000,
    system: [{ type: "text" as const, text: SYSTEM_PROMPT, cache_control: { type: "ephemeral" as const } }],
    output_config: { effort: "medium" as const, format: zodOutputFormat(ContentSchema) },
    messages: [{ role: "user" as const, content }],
  };
}

export type GenerationUsage = { inputTokens: number; outputTokens: number; cacheReadTokens: number; cacheWriteTokens: number };
export type GenerationResult =
  | { ok: true; content: GeneratedContent; usage: GenerationUsage }
  | { ok: false; reason: string; usage: GenerationUsage };

function usageOf(u: Anthropic.Usage | undefined): GenerationUsage {
  return {
    inputTokens: u?.input_tokens ?? 0,
    outputTokens: u?.output_tokens ?? 0,
    cacheReadTokens: u?.cache_read_input_tokens ?? 0,
    cacheWriteTokens: u?.cache_creation_input_tokens ?? 0,
  };
}

let sharedClient: Anthropic | null = null;
function client(): Anthropic {
  sharedClient ??= new Anthropic();
  return sharedClient;
}

/**
 * One synchronous generation. Bulk runs send the same `buildRequest` params through
 * the Batches API instead. A refusal is reported, never retried on another model:
 * the product is left as it is and listed for review.
 */
export async function generateContent(f: ProductFacts, feedback?: string[]): Promise<GenerationResult> {
  const run = (withImage: boolean) => client().messages.parse(buildRequest(f, { withImage, feedback }));
  let response;
  try {
    response = await run(true);
  } catch (e) {
    // An image the API cannot fetch must not block the page: write from the facts alone.
    if (e instanceof Anthropic.BadRequestError && f.heroImageUrl) response = await run(false);
    else throw e;
  }
  const usage = usageOf(response.usage);
  if (response.stop_reason === "refusal") return { ok: false, reason: "refusal", usage };
  if (response.stop_reason === "max_tokens") return { ok: false, reason: "max_tokens", usage };
  if (!response.parsed_output) return { ok: false, reason: "unparsed", usage };
  return { ok: true, content: response.parsed_output, usage };
}

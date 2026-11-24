import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { StringEnum, Type } from "@earendil-works/pi-ai";
import {
  DEFAULT_MAX_BYTES,
  DEFAULT_MAX_LINES,
  formatSize,
  truncateHead,
  type ExtensionAPI,
  withFileMutationQueue,
} from "@earendil-works/pi-coding-agent";
import { assessContent, type ContentQuality } from "./content-quality.js";
import { errorMessage } from "./converter-utils.js";
import { fetchJina } from "./jina.js";
import { fetchLightpanda, LightpandaUnavailable } from "./lightpanda.js";
import { convertLocalSource } from "./local-convert.js";
import { fetchLocalSource } from "./local-fetch.js";
import { fetchMarkdownNew } from "./markdown-new.js";
import type { ProviderResult } from "./provider-result.js";
import { RESPONSE_LIMIT_MESSAGE } from "./response-body.js";
import { validateUrl } from "./url-safety.js";
export { validateUrl } from "./url-safety.js";

const methods = ["auto", "ai", "browser"] as const;
type ConversionMethod = (typeof methods)[number];
const FetchWebMdParams = Type.Object({
  url: Type.String({ description: "Public http(s) URL to convert to clean Markdown" }),
  method: Type.Optional(StringEnum(methods, {
    description: "Conversion strategy: auto (default), ai, or browser for JavaScript-heavy pages",
  })),
  retain_images: Type.Optional(Type.Boolean({
    description: "Keep image links in the converted Markdown (default: false)",
  })),
});

const defaultOrder = ["markdown.new", "jina", "local", "lightpanda"] as const;
type ProviderName = (typeof defaultOrder)[number];
const browserOrder: readonly ProviderName[] = ["markdown.new", "lightpanda", "jina", "local"];

interface ProviderAttempt {
  provider: ProviderName;
  usedProxy?: boolean;
  ok: boolean;
  thin?: boolean;
  blocked?: boolean;
  textChars?: number;
  error?: string;
}

interface FetchWebMdDetails extends Omit<ProviderResult, "markdown" | "targetStatus" | "warnings"> {
  requestedUrl: string;
  method: ConversionMethod;
  provider: ProviderName;
  fallback?: boolean;
  primaryError?: string;
  warnings?: string[];
  attempts: ProviderAttempt[];
  truncation?: ReturnType<typeof truncateHead>;
  fullOutputPath?: string;
}

function browserAdvice(pi: ExtensionAPI): string | undefined {
  const activeTools = typeof pi.getActiveTools === "function" ? pi.getActiveTools() : [];
  return activeTools.some((name) => name.startsWith("browser_"))
    ? "Use the available browser_* tools to render and inspect the page."
    : undefined;
}

async function fetchLocalMarkdown(
  url: string, method: ConversionMethod, retainImages: boolean, pi: ExtensionAPI, signal?: AbortSignal,
): Promise<ProviderResult> {
  const source = await fetchLocalSource(url, { signal, retainImages });
  const local = convertLocalSource(source, retainImages);
  const warnings = [...local.warnings];
  if (method === "browser") warnings.push("The local fallback cannot execute JavaScript, despite method: browser.");
  if (local.partial) {
    warnings.push(browserAdvice(pi) ?? "Static extraction may be incomplete because this page needs client-side rendering.");
  }
  let markdown = local.content;
  if (warnings.length > 0) {
    markdown += `\n> **${local.partial ? "Incomplete static fallback" : "Fallback note"}:** ${warnings.join(" ")}\n`;
  }
  return { markdown, sourceUrl: local.sourceUrl, title: local.title, conversionMethod: local.conversionMethod, warnings, partial: local.partial };
}

interface Candidate {
  provider: ProviderName;
  result: ProviderResult;
  quality: ContentQuality;
}

function candidateIsBetter(next: Candidate, current: Candidate | undefined): boolean {
  if (!current) return true;
  if (next.quality.blocked !== current.quality.blocked) return !next.quality.blocked;
  return next.quality.textChars > current.quality.textChars;
}

async function selectProvider(
  providers: Record<ProviderName, () => Promise<ProviderResult>>,
  order: readonly ProviderName[],
  pi: ExtensionAPI,
  signal?: AbortSignal,
) {
  const attempts: ProviderAttempt[] = [];
  const errors: string[] = [];
  const warnings: string[] = [];
  let selected: Candidate | undefined;
  for (const provider of order) {
    if (signal?.aborted) throw new Error("fetch_web_md request was aborted.", { cause: signal.reason });
    try {
      const result = await providers[provider]();
      const quality = assessContent(result.markdown, result);
      const { thin, blocked, textChars } = quality;
      attempts.push({ provider, usedProxy: result.usedProxy, ok: true, thin, blocked, textChars });
      const next = { provider, result, quality };
      if (!thin && !blocked) {
        selected = next;
        break;
      }
      if (candidateIsBetter(next, selected)) selected = next;
    } catch (error) {
      if (signal?.aborted) throw error;
      const message = errorMessage(error);
      attempts.push({ provider, ok: false, error: message });
      errors.push(message);
      if (error instanceof LightpandaUnavailable) warnings.push(message);
      if (provider === "markdown.new" && message.includes(RESPONSE_LIMIT_MESSAGE)) throw error;
    }
  }
  if (!selected) {
    const advice = browserAdvice(pi);
    const [primary = "All web Markdown providers failed.", ...rest] = errors;
    throw new Error(`${primary}${rest.length > 0 ? ` Fallback attempts failed: ${rest.join(" | ")}` : ""}${advice ? ` ${advice}` : ""}`);
  }
  return { selected, attempts, warnings, primaryError: errors[0] };
}

async function saveFullOutput(content: string): Promise<string> {
  const tempDirectory = await mkdtemp(join(tmpdir(), "pi-fetch-web-md-"));
  const fullOutputPath = join(tempDirectory, "page.md");
  await withFileMutationQueue(fullOutputPath, () => writeFile(fullOutputPath, content, "utf8"));
  return fullOutputPath;
}

export default function (pi: ExtensionAPI) {
  pi.registerTool({
    name: "fetch_web_md",
    label: "Fetch Web Markdown",
    description:
      `Convert a public web URL to clean Markdown via markdown.new, Jina, a bounded static fallback, and Lightpanda for client-rendered pages. Rate-limited converter requests retry through $ROTATE_PROXY_URL when configured. Output is truncated to ${DEFAULT_MAX_LINES} lines or ${formatSize(DEFAULT_MAX_BYTES)} (whichever is hit first); the complete result is saved to a temporary file when truncated.`,
    promptSnippet: "Fetch a public web page as Markdown with converter, static, and Lightpanda fallbacks",
    promptGuidelines: [
      "Use fetch_web_md to read or research a public web page when its Markdown content is needed.",
      "When this tool marks a result incomplete and browser_* tools are available, use browser tools to render and inspect the page.",
    ],
    parameters: FetchWebMdParams,

    async execute(_toolCallId, params, signal) {
      const url = validateUrl(params.url);
      const method = params.method ?? "auto";
      const retainImages = params.retain_images ?? false;
      const { selected, attempts, warnings, primaryError } = await selectProvider({
        "markdown.new": () => fetchMarkdownNew(url, method, retainImages, signal),
        jina: () => fetchJina(url, retainImages, signal),
        local: () => fetchLocalMarkdown(url, method, retainImages, pi, signal),
        lightpanda: () => fetchLightpanda(url, retainImages, signal),
      }, method === "browser" ? browserOrder : defaultOrder, pi, signal);

      const { result, provider, quality } = selected;
      let markdown = result.markdown;
      warnings.push(...result.warnings);
      if (quality.thin || quality.blocked) {
        warnings.push(`All available converters returned thin or blocked content; selected the best available ${provider} result (${quality.textChars} meaningful characters).`);
        const advice = browserAdvice(pi);
        if (advice) warnings.push(advice);
        markdown += `\n> **Incomplete fetch:** ${warnings.join(" ")}\n`;
      }
      const details: FetchWebMdDetails = {
        requestedUrl: url,
        sourceUrl: result.sourceUrl || url,
        title: result.title,
        method,
        provider,
        conversionMethod: result.conversionMethod,
        durationMs: result.durationMs,
        markdownTokens: result.markdownTokens,
        rateLimitRemaining: result.rateLimitRemaining,
        usedProxy: result.usedProxy,
        fallback: provider !== "markdown.new",
        primaryError,
        warnings: warnings.length > 0 ? warnings : undefined,
        partial: Boolean(result.partial || quality.thin || quality.blocked),
        attempts,
      };
      const truncation = truncateHead(markdown, { maxLines: DEFAULT_MAX_LINES, maxBytes: DEFAULT_MAX_BYTES });
      let text = truncation.content;
      if (truncation.truncated) {
        const fullOutputPath = await saveFullOutput(markdown);
        details.truncation = truncation;
        details.fullOutputPath = fullOutputPath;
        text += `\n\n[Output truncated: showing ${truncation.outputLines} of ${truncation.totalLines} lines (${formatSize(truncation.outputBytes)} of ${formatSize(truncation.totalBytes)}). Full output saved to: ${fullOutputPath}]`;
      }
      return { content: [{ type: "text", text }], details };
    },
  });
}

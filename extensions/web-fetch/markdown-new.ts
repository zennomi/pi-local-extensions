import type { Dispatcher } from "undici";
import { ConverterError, hasRateLimitSignal, isRecord, readResponseText, withConverterRequest, withProxyRetry } from "./converter-utils.js";
import type { ProviderResult } from "./provider-result.js";

const MARKDOWN_NEW_URL = "https://markdown.new/";

function parsePayload(raw: string, response: Response): Record<string, unknown> | undefined {
  try {
    const value: unknown = JSON.parse(raw);
    return isRecord(value) ? value : undefined;
  } catch {
    if (response.ok) {
      throw new Error(`markdown.new returned an invalid JSON response (${response.status} ${response.statusText}).`);
    }
    return undefined;
  }
}

class MarkdownNewError extends ConverterError {
  constructor(message: string, status: number, readonly rateLimited: boolean) {
    super(message, "markdown.new", status, rateLimited || status === 403);
    this.name = "MarkdownNewError";
  }
}

function rateLimitRemaining(response: Response): string | undefined {
  return response.headers.get("x-rate-limit-remaining") ?? response.headers.get("x-ratelimit-remaining") ?? undefined;
}

function upstreamFailure(response: Response, payload?: Record<string, unknown>): MarkdownNewError {
  const apiError = typeof payload?.error === "string" ? payload.error : undefined;
  const reason = apiError ?? (response.status === 429 ? "Rate limit exceeded; try again later." : response.statusText || "Request failed.");
  const rateLimited = response.status === 429 || rateLimitRemaining(response) === "0" || hasRateLimitSignal(reason);
  return new MarkdownNewError(`markdown.new conversion failed (${response.status}): ${reason}`, response.status, rateLimited);
}

export async function fetchMarkdownNew(url: string, method: string, retainImages: boolean, signal?: AbortSignal): Promise<ProviderResult> {
  const { value: { payload, response }, usedProxy } = await withProxyRetry(
    (dispatcher) => withConverterRequest("markdown.new", signal, async (requestSignal) => {
      const request: RequestInit & { dispatcher?: Dispatcher } = {
        method: "POST",
        headers: { Accept: "application/json", "Content-Type": "application/json" },
        body: JSON.stringify({ url, method, retain_images: retainImages }),
        signal: requestSignal,
      };
      if (dispatcher) request.dispatcher = dispatcher;
      const response = await fetch(MARKDOWN_NEW_URL, request);
      const payload = parsePayload(await readResponseText(response, "markdown.new"), response);
      if (!response.ok || payload?.success !== true) throw upstreamFailure(response, payload);
      return { payload, response };
    }),
    signal,
  );
  if (typeof payload.content !== "string" || payload.content.length === 0) {
    throw new Error("markdown.new returned no Markdown content.");
  }
  return {
    markdown: payload.content,
    sourceUrl: typeof payload.url === "string" && payload.url ? payload.url : url,
    title: typeof payload.title === "string" ? payload.title : undefined,
    conversionMethod: typeof payload.method === "string" ? payload.method : undefined,
    durationMs: typeof payload.duration_ms === "number" ? payload.duration_ms : undefined,
    markdownTokens: response.headers.get("x-markdown-tokens") ?? undefined,
    rateLimitRemaining: rateLimitRemaining(response),
    warnings: [],
    usedProxy,
  };
}

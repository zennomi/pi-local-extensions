import type { Dispatcher } from "undici";
import {
  ConverterError,
  hasRateLimitSignal,
  isRecord,
  withConverterRequest,
  readResponseText,
  withProxyRetry,
} from "./converter-utils.js";

import type { ProviderResult } from "./provider-result.js";

const JINA_URL = "https://r.jina.ai/";

interface JinaData {
  title?: unknown;
  url?: unknown;
  content?: unknown;
  warning?: unknown;
  httpStatus?: unknown;
}

interface JinaResponse {
  code?: unknown;
  status?: unknown;
  data?: unknown;
  error?: unknown;
  message?: unknown;
}

function rateLimitRemaining(response: Response): string | undefined {
  return response.headers.get("x-ratelimit-remaining") ?? response.headers.get("x-rate-limit-remaining") ?? undefined;
}

function payloadData(payload: JinaResponse): JinaData | undefined {
  return isRecord(payload.data) ? payload.data : undefined;
}

function failure(response: Response, payload?: JinaResponse): ConverterError {
  const data = payloadData(payload ?? {});
  const reason =
    (typeof payload?.error === "string" && payload.error) ||
    (typeof payload?.message === "string" && payload.message) ||
    (typeof data?.warning === "string" && data.warning) ||
    response.statusText ||
    "Request failed.";
  const status = response.status || (typeof payload?.code === "number" ? payload.code : 0);
  const remaining = rateLimitRemaining(response);
  const retryViaProxy =
    response.status === 429 ||
    response.status === 403 ||
    remaining === "0" ||
    hasRateLimitSignal(reason);
  return new ConverterError(
    `Jina conversion failed (${status}): ${reason}`,
    "jina",
    status,
    retryViaProxy,
  );
}

async function requestJina(
  url: string,
  retainImages: boolean,
  signal: AbortSignal | undefined,
  dispatcher?: Dispatcher,
): Promise<ProviderResult> {
  return withConverterRequest("Jina", signal, async (requestSignal) => {
    const request: RequestInit & { dispatcher?: Dispatcher } = {
      method: "GET",
      headers: {
        Accept: "application/json",
        ...(retainImages ? {} : { "X-Retain-Images": "none" }),
        ...(process.env.JINA_API_KEY?.trim()
          ? { Authorization: `Bearer ${process.env.JINA_API_KEY.trim()}` }
          : {}),
      },
      signal: requestSignal,
    };
    if (dispatcher) request.dispatcher = dispatcher;

    const response = await fetch(`${JINA_URL}${url}`, request);
    const raw = await readResponseText(response, "jina");
    let payload: JinaResponse | undefined;
    try {
      const parsed: unknown = JSON.parse(raw);
      payload = isRecord(parsed) ? parsed : undefined;
    } catch (error) {
      throw new ConverterError(
        `Jina returned invalid JSON (${response.status} ${response.statusText}).`,
        "jina",
        response.status,
        true,
        { cause: error },
      );
    }

    if (!response.ok || (typeof payload?.code === "number" && payload.code >= 400 && !payloadData(payload)?.content)) {
      throw failure(response, payload);
    }

    const data = payloadData(payload ?? {});
    if (!data || typeof data.content !== "string" || data.content.length === 0) {
      throw new ConverterError("Jina returned no Markdown content.", "jina", response.status, true);
    }

    const targetStatus = typeof data.httpStatus === "number" ? data.httpStatus : undefined;
    const warnings = typeof data.warning === "string" && data.warning ? [data.warning] : [];
    return {
      markdown: data.content,
      title: typeof data.title === "string" && data.title ? data.title : undefined,
      sourceUrl: typeof data.url === "string" ? data.url : url,
      conversionMethod: "Jina Reader",
      warnings,
      targetStatus,
      rateLimitRemaining: rateLimitRemaining(response),
    };
  });
}

export async function fetchJina(
  url: string,
  retainImages: boolean,
  signal?: AbortSignal,
): Promise<ProviderResult> {
  const { value, usedProxy } = await withProxyRetry(
    (dispatcher) => requestJina(url, retainImages, signal, dispatcher),
    signal,
  );
  return { ...value, usedProxy };
}

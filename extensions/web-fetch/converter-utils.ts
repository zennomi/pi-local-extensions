import { ProxyAgent, type Dispatcher } from "undici";

import { declaredBodyTooLarge, readBoundedBody, responseSizeError } from "./response-body.js";

const TIMEOUT_MS = 30_000;

export class ConverterError extends Error {
  constructor(
    message: string,
    readonly provider: string,
    readonly status: number,
    readonly retryViaProxy: boolean,
    options?: { cause?: unknown },
  ) {
    super(message, options);
    this.name = "ConverterError";
  }
}

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function hasRateLimitSignal(value: string | undefined): boolean {
  return value !== undefined && /rate[ -]?limit|too many requests|throttl|quota|request limit/i.test(value);
}

export function rotateProxyUrl(): string | undefined {
  const value = process.env.ROTATE_PROXY_URL?.trim();
  if (!value) return undefined;

  try {
    const url = new URL(value);
    if (url.protocol !== "http:" && url.protocol !== "https:") return undefined;
    return url.toString();
  } catch {
    return undefined;
  }
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export async function readResponseText(response: Response, source: string): Promise<string> {
  if (declaredBodyTooLarge(response)) throw responseSizeError(source);
  return readBoundedBody(response, source);
}

/** Keep the deadline active through both the HTTP request and consumption of its body. */
export async function withConverterRequest<T>(
  label: string,
  signal: AbortSignal | undefined,
  request: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  const aborted = (cause: unknown) => new Error(`${label} request was aborted.`, { cause });
  if (signal?.aborted) throw aborted(signal.reason);

  const controller = new AbortController();
  const abortFromParent = () => controller.abort(signal?.reason);
  signal?.addEventListener("abort", abortFromParent, { once: true });
  let timedOut = false;
  const timeout = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, TIMEOUT_MS);

  try {
    return await request(controller.signal);
  } catch (error) {
    if (timedOut) throw new Error(`${label} request timed out after ${TIMEOUT_MS / 1_000}s.`, { cause: error });
    if (signal?.aborted) throw aborted(error);
    if (errorMessage(error).includes("response exceeds the") || error instanceof ConverterError) throw error;
    throw new ConverterError(`${label} request failed: ${errorMessage(error)}`, label.toLowerCase(), 0, true, { cause: error });
  } finally {
    clearTimeout(timeout);
    signal?.removeEventListener("abort", abortFromParent);
  }
}

export async function withProxyRetry<T>(
  attempt: (dispatcher?: Dispatcher, proxyUrl?: string) => Promise<T>,
  signal?: AbortSignal,
): Promise<{ value: T; usedProxy?: boolean }> {
  try {
    return { value: await attempt() };
  } catch (primaryError) {
    if (!(primaryError instanceof ConverterError) || !primaryError.retryViaProxy || signal?.aborted) {
      throw primaryError;
    }

    const proxyUrl = rotateProxyUrl();
    if (!proxyUrl) throw primaryError;

    let proxy: ProxyAgent;
    try {
      proxy = new ProxyAgent(proxyUrl);
    } catch (proxyError) {
      throw new Error(
        `${errorMessage(primaryError)} Proxy fallback is unavailable because ROTATE_PROXY_URL is invalid.`,
        { cause: proxyError },
      );
    }

    try {
      const value = await attempt(proxy, proxyUrl);
      return { value, usedProxy: true };
    } catch (proxyError) {
      if (signal?.aborted) throw proxyError;
      throw new Error(
        `${errorMessage(primaryError)} Proxy retry via ROTATE_PROXY_URL failed: ${errorMessage(proxyError)}`,
        { cause: proxyError },
      );
    } finally {
      await proxy.close().catch(() => undefined);
    }
  }
}

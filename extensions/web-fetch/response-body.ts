import { formatSize } from "@earendil-works/pi-coding-agent";
import type { Response as UndiciResponse } from "undici";

export const MAX_RESPONSE_BYTES = 10 * 1024 * 1024;
export const RESPONSE_LIMIT_MESSAGE = `response exceeds the ${formatSize(MAX_RESPONSE_BYTES)} limit`;

export function responseSizeError(source: string): Error {
  return new Error(`${source} ${RESPONSE_LIMIT_MESSAGE}.`);
}

type HttpResponse = Response | UndiciResponse;

export function declaredBodyTooLarge(response: HttpResponse): boolean {
  const length = Number(response.headers.get("content-length"));
  return Number.isSafeInteger(length) && length > MAX_RESPONSE_BYTES;
}

export async function readBoundedBody(response: HttpResponse, source: string): Promise<string> {
  if (!response.body) return "";
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  const chunks: string[] = [];
  let bytes = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > MAX_RESPONSE_BYTES) {
        await reader.cancel().catch(() => undefined);
        throw responseSizeError(source);
      }
      chunks.push(decoder.decode(value, { stream: true }));
    }
    chunks.push(decoder.decode());
    return chunks.join("");
  } finally {
    reader.releaseLock();
  }
}

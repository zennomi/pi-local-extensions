import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { MockAgent } from "undici";
import { afterEach, beforeEach, vi } from "vitest";
import extension from "../../extensions/web-fetch/index.js";
import { setLocalDispatcherForTesting } from "../../extensions/web-fetch/local-fetch.js";
import { setLightpandaRunnerForTesting } from "../../extensions/web-fetch/lightpanda.js";

interface RegisteredTool {
  name: string;
  label: string;
  description: string;
  promptSnippet: string;
  promptGuidelines: string[];
  parameters: unknown;
  execute(
    toolCallId: string,
    params: { url: string; method?: "auto" | "ai" | "browser"; retain_images?: boolean },
    signal?: AbortSignal,
  ): Promise<{ content: Array<{ type: "text"; text: string }>; details: Record<string, unknown> }>;
}

export function getTool(activeTools: string[] = []): RegisteredTool {
  let registered: RegisteredTool | undefined;
  extension({
    registerTool(tool: unknown) { registered = tool as RegisteredTool; },
    getActiveTools: () => activeTools,
  } as ExtensionAPI);
  if (!registered) throw new Error("Extension did not register its tool.");
  return registered;
}

/** All local fallback requests must match an interceptor, including in converter failure tests. */
export function useWebFetchFixture() {
  let agent: MockAgent;
  beforeEach(() => {
    agent = new MockAgent();
    agent.disableNetConnect();
    setLocalDispatcherForTesting(agent);
    vi.stubEnv("ROTATE_PROXY_URL", "");
    vi.stubEnv("PI_WEB_FETCH_LIGHTPANDA", "0");
    vi.stubEnv("JINA_API_KEY", "");
  });
  afterEach(async () => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    setLocalDispatcherForTesting();
    setLightpandaRunnerForTesting();
    await agent.close();
  });
  return (origin: string) => agent.get(origin);
}

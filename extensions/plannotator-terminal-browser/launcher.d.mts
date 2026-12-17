export type Layout = "right" | "below";

export interface RunResult {
  code: number;
  stdout: string;
  stderr: string;
}

export type Run = (
  command: string,
  args: string[],
  options?: { env?: NodeJS.ProcessEnv; timeout?: number },
) => Promise<RunResult>;

export interface PaneRecord {
  url: string;
  layout: Layout;
  blockId: string;
  anchor: string;
  createdAt: string;
}

export interface PaneSize {
  columns: number;
  widthPx?: number;
  heightPx?: number;
}

export const PANE_LABEL: string;
export const PREVIOUS_BROWSER_ENV: string;
export const NARROW_COLS_ENV: string;
export const REGISTRY_DIR_ENV: string;
export const DISPLAY_SCALE_ENV: string;
export const DISPLAY_SCALE_SCRIPT: string;

export function launcherPath(): string;
export function isLauncher(value: string | undefined): boolean;
export function findOnPath(command: string, env?: NodeJS.ProcessEnv): string | undefined;
export function findTerminalBrowser(env?: NodeJS.ProcessEnv): string | undefined;
export function narrowCols(env?: NodeJS.ProcessEnv): number | undefined;
export function chooseLayout(size: PaneSize | undefined, narrow?: number): Layout;
export function buildRexArgs(
  layout: Layout,
  anchor: string,
  terminalBrowser: string,
  url: string,
  displayScale?: number,
): string[];
export function parseDisplayScale(stdout: string): number | undefined;
export function detectDisplayScale(options?: {
  env?: NodeJS.ProcessEnv;
  run?: Run;
  platform?: NodeJS.Platform;
}): Promise<number | undefined>;
export function parseSize(stdout: string): PaneSize | undefined;
export function parseCreated(stdout: string): { blockId: string } | undefined;
export function registryDir(env?: NodeJS.ProcessEnv, uid?: number | string): string;
export function readRecord(url: string, dir?: string): Promise<PaneRecord | undefined>;
export function writeRecord(record: PaneRecord, dir?: string): Promise<void>;
export function removeRecord(url: string, dir?: string): Promise<void>;
export function fallbackCommand(
  url: string,
  options?: { previous?: string; browser?: string; platform?: NodeJS.Platform },
): { command: string; args: string[] } | undefined;
export const runCommand: Run;
export function openInRex(
  url: string,
  options?: { env?: NodeJS.ProcessEnv; run?: Run; terminalBrowser?: string; rex?: string; platform?: NodeJS.Platform },
): Promise<{ action: "opened" | "focused"; record: PaneRecord }>;
export function closeForUrl(
  url: string,
  options?: { env?: NodeJS.ProcessEnv; run?: Run; rex?: string },
): Promise<boolean>;
export function main(argv?: string[], env?: NodeJS.ProcessEnv): Promise<number>;

export interface ProviderResult {
  markdown: string;
  sourceUrl: string;
  title?: string;
  conversionMethod?: string;
  warnings: string[];
  partial?: boolean;
  targetStatus?: number;
  usedProxy?: boolean;
  durationMs?: number;
  markdownTokens?: string;
  rateLimitRemaining?: string;
}

// Mastra stream aggregates and V2 providers use numeric totals. Direct V3
// generations (including checkpoint retries) report nested token details.
type TokenUsage = {
  inputTokens?: number | { total?: number; cacheRead?: number };
  outputTokens?: number | { total?: number };
  cachedInputTokens?: number;
  inputDetails?: { cacheRead?: number };
  inputTokenDetails?: { cacheReadTokens?: number };
};

function add(total: number | null, value?: number): number | null {
  return total !== null && typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
    ? total + value : null;
}

export class RoundModelUsage {
  private input: number | null = 0;
  private output: number | null = 0;
  private cached: number | null = 0;
  private recorded = false;
  summaryRequests = 0;

  get inputTokens() { return this.recorded ? this.input : null; }
  get outputTokens() { return this.recorded ? this.output : null; }
  get cacheReadTokens() { return this.recorded ? this.cached : null; }

  // Missing usage for even one call makes that dimension unknown for the round.
  record(usage?: TokenUsage | null) {
    this.recorded = true;
    const input = usage?.inputTokens;
    const output = usage?.outputTokens;
    this.input = add(this.input, typeof input === 'number' ? input : input?.total);
    this.output = add(this.output, typeof output === 'number' ? output : output?.total);
    this.cached = add(this.cached, usage?.cachedInputTokens ?? usage?.inputDetails?.cacheRead
      ?? usage?.inputTokenDetails?.cacheReadTokens ?? (typeof input === 'object' ? input?.cacheRead : undefined));
  }

  async summary<T extends { usage?: TokenUsage }>(generate: () => Promise<T>): Promise<T> {
    this.summaryRequests++;
    try {
      const response = await generate();
      this.record(response.usage);
      return response;
    } catch (error) {
      this.record(null);
      throw error;
    }
  }
}

export type { TokenUsage };

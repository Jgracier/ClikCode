import type { TokenUsage, UsageReport } from '../../../agent/model-client.js';
import { turnStopReason, type TurnUsage } from '../../../harness/protocol/turn-usage.js';

/** The agent loop's usage in the shape every harness reports. Cost arrives
 * in micro-dollars; the context estimate is the loop's own, taken the way it
 * decides when to compact. */
export function agentTurnUsage(report: TokenUsage & Partial<UsageReport>): TurnUsage {
  const usage: TurnUsage = {};
  if (report.input !== undefined) usage.input = report.input;
  if (report.output !== undefined) usage.output = report.output;
  if (report.cached !== undefined) usage.cacheRead = report.cached;
  if (report.cacheWrite !== undefined) usage.cacheWrite = report.cacheWrite;
  if (report.reasoning !== undefined) usage.reasoning = report.reasoning;
  if (report.costMicroUsd !== undefined) usage.costUsd = report.costMicroUsd / 1_000_000;
  if (report.meteredMicroUsd !== undefined || report.gpuMicroUsd !== undefined) {
    usage.costBreakdown = {
      ...(report.meteredMicroUsd !== undefined ? { meteredUsd: report.meteredMicroUsd / 1_000_000 } : {}),
      ...(report.gpuMicroUsd !== undefined ? { gpuUsd: report.gpuMicroUsd / 1_000_000 } : {}),
    };
  }
  if (report.contextWindow !== undefined) usage.contextWindow = report.contextWindow;
  if (report.contextTokens !== undefined) usage.contextUsed = report.contextTokens;
  const stopReason = turnStopReason(report.stopReason);
  if (stopReason) usage.stopReason = stopReason;
  return usage;
}

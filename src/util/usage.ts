/**
 * Token / context totals from the Grok CLI ACP session.
 *
 * CLI 1.0.97 (build 945b2101f8a1) does not send `usage_update`. A finished
 * turn carries totals on the `turn_completed` session update (`usage`) and
 * on the `session/prompt` result `_meta`. `usage_update` (`used` / `size` /
 * `cost`) is still accepted if a later CLI sends it.
 *
 * Prompt `_meta` (PromptResponseMeta in the 1.0.97 binary) is camelCase:
 * `totalTokens`, `modelId`, `inputTokens`, `outputTokens`, `reasoningTokens`.
 * The CLI docs also describe `_meta.usage.inputTokens` (PromptUsage) as the
 * full prompt sum. `totalContextTokens` is the model context window; on
 * 1.0.97 `initialize` puts it on each model
 * (`_meta.modelState.availableModels[]._meta.totalContextTokens`).
 * `turn_completed` / `turn_usage` carry a `usage` object. ResponseUsage in
 * the same binary is snake_case (`input_tokens`, `output_tokens`,
 * `cache_read_input_tokens`, `cache_creation_input_tokens`). Both casings
 * are read. No cost is invented when the payload has none.
 */
import type { UsageInfo } from '../acp/types';

/** Fields to merge into the footer. Absent means "not in this payload". */
export interface UsagePatch {
  used?: number;
  size?: number;
  cost?: { amount: number; currency: string };
}

const USED_KEYS = ['totalTokens', 'total_tokens', 'tokens_used', 'tokensUsed', 'used'] as const;

/** Full prompt sum when the payload has no `totalTokens` (CLI docs: PromptUsage). */
const USED_FALLBACK_KEYS = ['inputTokens', 'input_tokens'] as const;

const SIZE_KEYS = [
  'totalContextTokens',
  'total_context_tokens',
  'context_window',
  'contextWindow',
  'contextWindowTokens',
  'context_window_size',
  'size',
] as const;

function readNum(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value) && value >= 0) {
    return value;
  }
  if (typeof value === 'string' && value.trim()) {
    const n = Number(value);
    if (Number.isFinite(n) && n >= 0) {
      return n;
    }
  }
  return undefined;
}

function firstNum(obj: Record<string, unknown>, keys: readonly string[]): number | undefined {
  for (const key of keys) {
    const n = readNum(obj[key]);
    if (n != null) {
      return n;
    }
  }
  return undefined;
}

function readCost(obj: Record<string, unknown>): UsagePatch['cost'] | undefined {
  const cost = obj.cost ?? obj.Cost;
  if (cost && typeof cost === 'object') {
    const record = cost as Record<string, unknown>;
    const amount = readNum(record.amount);
    if (amount != null) {
      const currency =
        typeof record.currency === 'string' && record.currency.trim()
          ? record.currency
          : 'USD';
      return { amount, currency };
    }
  }
  for (const key of ['costUsd', 'costUSD', 'total_cost_usd'] as const) {
    const amount = readNum(obj[key]);
    if (amount != null) {
      return { amount, currency: 'USD' };
    }
  }
  return undefined;
}

function readUsage(value: unknown): UsagePatch | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return undefined;
  }
  const obj = value as Record<string, unknown>;
  const used = firstNum(obj, USED_KEYS) ?? firstNum(obj, USED_FALLBACK_KEYS);
  const size = firstNum(obj, SIZE_KEYS);
  const cost = readCost(obj);
  if (used == null && size == null && !cost) {
    return undefined;
  }
  return {
    ...(used != null ? { used } : {}),
    ...(size != null ? { size } : {}),
    ...(cost ? { cost } : {}),
  };
}

function overlay(base: UsagePatch | undefined, over: UsagePatch | undefined): UsagePatch | undefined {
  if (!base) {
    return over;
  }
  if (!over) {
    return base;
  }
  const used = over.used ?? base.used;
  const size = over.size ?? base.size;
  const cost = over.cost ?? base.cost;
  if (used == null && size == null && !cost) {
    return undefined;
  }
  return {
    ...(used != null ? { used } : {}),
    ...(size != null ? { size } : {}),
    ...(cost ? { cost } : {}),
  };
}

/**
 * `usage_update`, `turn_completed`, or `turn_usage`.
 * Other session updates return undefined.
 */
export function usageFromSessionUpdate(update: unknown): UsagePatch | undefined {
  if (!update || typeof update !== 'object') {
    return undefined;
  }
  const record = update as Record<string, unknown>;
  const kind = typeof record.sessionUpdate === 'string' ? record.sessionUpdate : '';
  if (kind === 'usage_update') {
    return readUsage(record);
  }
  if (kind === 'turn_completed' || kind === 'turn_usage') {
    return overlay(readUsage(record.usage), readUsage(record));
  }
  return undefined;
}

/**
 * `session/prompt` result `_meta`. Top-level `totalTokens` /
 * `totalContextTokens` win over a nested `usage` object when both are set.
 */
export function usageFromPromptMeta(meta: unknown): UsagePatch | undefined {
  if (!meta || typeof meta !== 'object') {
    return undefined;
  }
  const record = meta as Record<string, unknown>;
  return overlay(readUsage(record.usage), readUsage(record));
}

/**
 * Context window from a model catalog entry (`_meta.totalContextTokens`).
 * Observed on CLI 1.0.97 initialize: 500000 for grok-4.6 and grok-4.5.
 */
export function contextWindowTokens(
  models:
    | ReadonlyArray<{ modelId?: string; _meta?: Record<string, unknown> }>
    | undefined,
  modelId: string | undefined
): number | undefined {
  if (!models?.length || !modelId) {
    return undefined;
  }
  const entry = models.find((m) => m.modelId === modelId);
  const n = readNum(entry?._meta?.totalContextTokens);
  return n != null && n > 0 ? n : undefined;
}

/** Merge a payload into the footer model. A missing field keeps the previous value. */
export function mergeUsage(
  prev: UsageInfo | undefined,
  patch: UsagePatch | undefined
): UsageInfo | undefined {
  if (!patch || (patch.used == null && patch.size == null && !patch.cost)) {
    return prev;
  }
  const used = patch.used ?? prev?.used ?? 0;
  const size = patch.size ?? prev?.size ?? 0;
  const cost = patch.cost ?? prev?.cost;
  return cost ? { used, size, cost } : { used, size };
}

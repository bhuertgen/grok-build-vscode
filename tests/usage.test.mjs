import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const {
  usageFromSessionUpdate,
  usageFromPromptMeta,
  contextWindowTokens,
  mergeUsage,
} = require('../dist-test/usage.js');

describe('usage_update is still accepted', () => {
  it('maps used, size, and cost', () => {
    assert.deepEqual(
      usageFromSessionUpdate({
        sessionUpdate: 'usage_update',
        used: 1200,
        size: 500000,
        cost: { amount: 0.0127, currency: 'USD' },
      }),
      { used: 1200, size: 500000, cost: { amount: 0.0127, currency: 'USD' } }
    );
  });
});

describe('turn_completed.usage (CLI 1.0.97)', () => {
  it('reads camelCase Usage fields; totalTokens is the footer used count', () => {
    assert.deepEqual(
      usageFromSessionUpdate({
        sessionUpdate: 'turn_completed',
        stop_reason: 'end_turn',
        usage: {
          totalTokens: 1500,
          inputTokens: 1200,
          outputTokens: 300,
          thoughtTokens: 40,
          cachedWriteTokens: 0,
          cost: { amount: 0.01, currency: 'USD' },
        },
      }),
      { used: 1500, cost: { amount: 0.01, currency: 'USD' } }
    );
  });

  it('reads snake_case ResponseUsage and turn_usage', () => {
    const patch = usageFromSessionUpdate({
      sessionUpdate: 'turn_usage',
      usage: {
        input_tokens: 812,
        output_tokens: 45,
        cache_read_input_tokens: 0,
        cache_creation_input_tokens: 0,
      },
    });
    assert.deepEqual(patch, { used: 812 });
  });

  it('prefers total_tokens over input_tokens', () => {
    assert.equal(
      usageFromSessionUpdate({
        sessionUpdate: 'turn_completed',
        usage: { total_tokens: 50103, input_tokens: 7210 },
      }).used,
      50103
    );
  });

  it('ignores other session updates', () => {
    assert.equal(usageFromSessionUpdate({ sessionUpdate: 'agent_message_chunk', used: 9 }), undefined);
    assert.equal(usageFromSessionUpdate(null), undefined);
  });
});

describe('prompt response _meta', () => {
  it('reads totalTokens and totalContextTokens', () => {
    assert.deepEqual(
      usageFromPromptMeta({
        totalTokens: 1800,
        totalContextTokens: 500000,
        inputTokens: 1500,
        outputTokens: 300,
        reasoningTokens: 20,
        modelId: 'grok-4.6',
        cancellationCategory: undefined,
      }),
      { used: 1800, size: 500000 }
    );
  });

  it('reads nested PromptUsage inputTokens when totalTokens is absent', () => {
    assert.deepEqual(usageFromPromptMeta({ usage: { inputTokens: 800 } }), { used: 800 });
  });

  it('top-level totalTokens wins over nested usage', () => {
    assert.deepEqual(
      usageFromPromptMeta({
        totalTokens: 1800,
        usage: { inputTokens: 800, totalContextTokens: 256000 },
      }),
      { used: 1800, size: 256000 }
    );
  });

  it('does not invent a cost', () => {
    const patch = usageFromPromptMeta({ totalTokens: 10 });
    assert.equal(patch.cost, undefined);
    assert.equal(usageFromPromptMeta({ modelId: 'grok-4.6' }), undefined);
    assert.equal(usageFromPromptMeta(undefined), undefined);
  });
});

describe('context window and merge', () => {
  it('reads totalContextTokens for the current model', () => {
    const models = [
      { modelId: 'grok-4.6', _meta: { totalContextTokens: 500000 } },
      { modelId: 'grok-4.5', _meta: { totalContextTokens: 500000 } },
    ];
    assert.equal(contextWindowTokens(models, 'grok-4.6'), 500000);
    assert.equal(contextWindowTokens(models, 'missing'), undefined);
    assert.equal(contextWindowTokens(models, undefined), undefined);
  });

  it('keeps a previous window when the next payload has only tokens', () => {
    const prev = { used: 100, size: 500000 };
    const next = mergeUsage(prev, { used: 1800 });
    assert.deepEqual(next, { used: 1800, size: 500000 });
  });

  it('keeps a previous cost when the next payload has none', () => {
    const prev = { used: 100, size: 500000, cost: { amount: 0.01, currency: 'USD' } };
    assert.deepEqual(mergeUsage(prev, { used: 200 }), {
      used: 200,
      size: 500000,
      cost: { amount: 0.01, currency: 'USD' },
    });
  });

  it('returns the previous value when the patch is empty', () => {
    const prev = { used: 1, size: 2 };
    assert.equal(mergeUsage(prev, undefined), prev);
    assert.equal(mergeUsage(undefined, {}), undefined);
  });
});

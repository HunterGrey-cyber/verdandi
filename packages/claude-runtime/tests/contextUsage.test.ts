import { test } from 'node:test';
import assert from 'node:assert/strict';
import { makeFakeQuery } from './fakeQuery.js';
import { createSession } from '../src/session.js';
import { ContextUsageReader, MAX_REMEMBERED_WINDOWS, type ContextUsageReport } from '../src/contextUsage.js';
import type { ClaudeHostPolicy, ClaudeRuntimeEvent } from '../src/types.js';

const POLICY: ClaudeHostPolicy = { configuration: 'native', permissions: 'bypass', persistence: 'ephemeral', executable: 'host_cli', toolPolicy: { unrestricted: true }, streaming: 'complete' };

// Shapes as recorded from CLI 2.1.311 (fixtures/m1/success.messages.json): `message.model` is the
// `modelUsage` key, and each `modelUsage` entry carries `contextWindow` and `canonicalModel`.
const assistant = (usage: Record<string, unknown> | undefined, model = 'claude-sonnet-5', id = 'msg_1', parent: string | null = null) => ({
  type: 'assistant',
  parent_tool_use_id: parent,
  message: { id, model, role: 'assistant', content: [{ type: 'text', text: 'ok' }], ...(usage === undefined ? {} : { usage }) },
});
const usage = (input: number, creation: number, read: number, output = 7) => ({ input_tokens: input, cache_creation_input_tokens: creation, cache_read_input_tokens: read, output_tokens: output });
const result = (modelUsage: unknown) => ({ type: 'result', subtype: 'success', is_error: false, result: 'ok', stop_reason: 'end_turn', num_turns: 1, modelUsage });
const SONNET = { 'claude-sonnet-5': { inputTokens: 2, outputTokens: 50, cacheReadInputTokens: 0, cacheCreationInputTokens: 17221, contextWindow: 1000000, canonicalModel: 'claude-sonnet-5' } };

/** A reader whose every report is taken as sent, as the session does. */
function sending(reader = new ContextUsageReader()) {
  const send = (report: ContextUsageReport | undefined) => {
    if (report !== undefined) reader.sent(report);
    return report;
  };
  return {
    fromMessage: (message: unknown) => send(reader.fromMessage(message)),
    fromResult: (raw: Record<string, unknown>) => send(reader.fromResult(raw)),
    fromCompaction: (raw: Record<string, unknown>) => send(reader.fromCompaction(raw)),
    forgetWindows: () => reader.forgetWindows(),
    reset: () => reader.reset(),
  };
}

test('the reader sums uncached input, cache writes and cache reads, and adds the window once a result names it', () => {
  const reader = sending();
  assert.deepEqual(reader.fromMessage(assistant(usage(2, 17221, 0)).message), { usedTokens: 17223 });
  assert.deepEqual(reader.fromResult(result(SONNET)), { usedTokens: 17223, windowTokens: 1000000 });
  // Later requests report the window at once; output tokens are not part of the prompt.
  assert.deepEqual(reader.fromMessage(assistant(usage(5, 300, 17221, 900), 'claude-sonnet-5', 'msg_2').message), { usedTokens: 17526, windowTokens: 1000000 });
});

test('the reader reports only a change: the content blocks of one response repeat its usage', () => {
  const reader = sending();
  assert.deepEqual(reader.fromMessage(assistant(usage(2, 100, 0, 1)).message), { usedTokens: 102 });
  assert.equal(reader.fromMessage(assistant(usage(2, 100, 0, 40)).message), undefined);
  assert.equal(reader.fromResult(result({})), undefined, 'a result that names no window changes nothing');
  assert.deepEqual(reader.fromResult(result(SONNET)), { usedTokens: 102, windowTokens: 1000000 });
  assert.equal(reader.fromResult(result(SONNET)), undefined);
});

test('the window is the one of the model that served the latest request, by key or canonical name', () => {
  const reader = sending();
  reader.fromMessage(assistant(usage(1, 0, 0)).message);
  reader.fromResult(result({ ...SONNET, 'claude-haiku-4-5-20251001': { contextWindow: 200000, canonicalModel: 'claude-haiku-4-5' } }));
  assert.deepEqual(reader.fromMessage(assistant(usage(10, 0, 0), 'claude-haiku-4-5').message), { usedTokens: 10, windowTokens: 200000 });
  assert.deepEqual(reader.fromMessage(assistant(usage(11, 0, 0), 'claude-haiku-4-5-20251001').message), { usedTokens: 11, windowTokens: 200000 });
  // A model no result has named yet reports no window rather than another model's.
  assert.deepEqual(reader.fromMessage(assistant(usage(12, 0, 0), 'claude-opus-5-5').message), { usedTokens: 12 });
  assert.deepEqual(reader.fromMessage(assistant(usage(13, 0, 0), '').message), { usedTokens: 13 });
});

test('a message without a usable usage reports nothing and leaves the last request standing', () => {
  const reader = sending();
  assert.equal(reader.fromResult(result(SONNET)), undefined, 'no request yet');
  for (const bad of [undefined, {}, usage(0, 0, 0), { input_tokens: -1 }, { input_tokens: 1.5 }, { input_tokens: '9' }, { input_tokens: Number.MAX_SAFE_INTEGER, cache_read_input_tokens: 2 }]) {
    assert.equal(reader.fromMessage(assistant(bad as Record<string, unknown> | undefined).message), undefined, JSON.stringify(bad));
  }
  assert.equal(reader.fromMessage(assistant(usage(5, 0, 0), '<synthetic>').message), undefined);
  assert.equal(reader.fromMessage(null), undefined);
  // A counter of the wrong type counts as absent next to valid ones.
  assert.deepEqual(reader.fromMessage(assistant({ input_tokens: 4, cache_read_input_tokens: 'x', cache_creation_input_tokens: 6 }).message), { usedTokens: 10, windowTokens: 1000000 });
  for (const window of [0, -5, 1.5, '1000000', null]) {
    const fresh = sending();
    fresh.fromMessage(assistant(usage(1, 0, 0)).message);
    assert.equal(fresh.fromResult(result({ 'claude-sonnet-5': { contextWindow: window } })), undefined, String(window));
  }
  assert.equal(sending().fromResult(result([1, 2])), undefined);
});

test('the reader remembers a bounded number of windows, oldest learned first out', () => {
  const reader = sending();
  for (let i = 0; i <= MAX_REMEMBERED_WINDOWS; i++) reader.fromResult(result({ [`m${i}`]: { contextWindow: 1000 + i } }));
  assert.deepEqual(reader.fromMessage(assistant(usage(1, 0, 0), 'm0').message), { usedTokens: 1 });
  assert.deepEqual(reader.fromMessage(assistant(usage(1, 0, 0), `m${MAX_REMEMBERED_WINDOWS}`).message), { usedTokens: 1, windowTokens: 1000 + MAX_REMEMBERED_WINDOWS });
});

test('an exact modelUsage key wins over another entry\'s canonical name, in either order', () => {
  for (const order of [0, 1]) {
    const reader = sending();
    reader.fromMessage(assistant(usage(1, 0, 0), 'model-a').message);
    const exact = ['model-a', { contextWindow: 1000000 }] as const;
    const alias = ['model-a-v2', { contextWindow: 200000, canonicalModel: 'model-a' }] as const;
    const entries = order === 0 ? [exact, alias] : [alias, exact];
    assert.deepEqual(reader.fromResult(result(Object.fromEntries(entries))), { usedTokens: 1, windowTokens: 1000000 }, `order ${order}`);
  }
});

test('the latest request\'s model keeps its window even when its result names more models than are remembered', () => {
  const reader = sending();
  reader.fromMessage(assistant(usage(1, 0, 0), 'm0').message);
  const many: Record<string, unknown> = { m0: { contextWindow: 500 } };
  for (let i = 1; i <= MAX_REMEMBERED_WINDOWS + 4; i++) many[`m${i}`] = { contextWindow: 1000 + i };
  assert.deepEqual(reader.fromResult(result(many)), { usedTokens: 1, windowTokens: 500 });
});

test('a compaction reports the prompt it left; a reset and a model change forget what they invalidate', () => {
  const reader = sending();
  reader.fromMessage(assistant(usage(2, 0, 180000)).message);
  reader.fromResult(result(SONNET));
  assert.deepEqual(reader.fromCompaction({ compact_metadata: { trigger: 'manual', pre_tokens: 180002, post_tokens: 2565 } }), { usedTokens: 2565, windowTokens: 1000000 });
  for (const bad of [{}, { compact_metadata: null }, { compact_metadata: { post_tokens: 0 } }, { compact_metadata: { post_tokens: -1 } }, { compact_metadata: { post_tokens: '9' } }]) {
    assert.equal(reader.fromCompaction(bad), undefined, JSON.stringify(bad));
  }
  // After a reset the same reading as before is a new report, and a result alone has nothing to report.
  reader.reset();
  assert.equal(reader.fromResult(result(SONNET)), undefined);
  assert.deepEqual(reader.fromMessage(assistant(usage(1, 0, 2564)).message), { usedTokens: 2565, windowTokens: 1000000 });
  // A model change drops the learned windows until the next result names one.
  reader.forgetWindows();
  assert.deepEqual(reader.fromMessage(assistant(usage(1, 0, 3000)).message), { usedTokens: 3001 });
  assert.deepEqual(reader.fromResult(result(SONNET)), { usedTokens: 3001, windowTokens: 1000000 });
});

test('an exact key without a usable window still keeps another entry\'s canonical name out', () => {
  const reader = sending();
  reader.fromMessage(assistant(usage(1, 0, 0), 'model-a').message);
  reader.fromResult(result({ 'model-a': { contextWindow: 1000000 } }));
  assert.equal(reader.fromResult(result({ 'model-a': { inputTokens: 1 }, 'model-a-v2': { contextWindow: 200000, canonicalModel: 'model-a' } })), undefined);
});

test('a result that does not name the latest request\'s model cannot evict its window', () => {
  const reader = sending();
  reader.fromMessage(assistant(usage(1, 0, 0), 'm0').message);
  reader.fromResult(result({ m0: { contextWindow: 500 } }));
  const others: Record<string, unknown> = {};
  for (let i = 1; i <= MAX_REMEMBERED_WINDOWS + 4; i++) others[`m${i}`] = { contextWindow: 1000 + i };
  assert.equal(reader.fromResult(result(others)), undefined);
  assert.deepEqual(reader.fromCompaction({ compact_metadata: { post_tokens: 7 } }), { usedTokens: 7, windowTokens: 500 });
});

test('a candidate that was not sent is offered again', () => {
  const reader = new ContextUsageReader();
  assert.deepEqual(reader.fromMessage(assistant(usage(2, 100, 0)).message), { usedTokens: 102 });
  assert.deepEqual(reader.fromMessage(assistant(usage(2, 100, 0)).message), { usedTokens: 102 });
});

function contextEvents(events: ClaudeRuntimeEvent[]) {
  return events.filter((event) => event.type === 'context_usage');
}

test('through a session: main-thread requests report on the open turn, and the result adds the window ahead of turn_completed', async () => {
  const { query, controller } = makeFakeQuery();
  const session = createSession({ cwd: '/tmp/project', policy: POLICY }, () => query);
  const turnId = session.sendTurn('hi').turnId;
  controller.emit(assistant(usage(2, 17221, 0)) as never);
  controller.emit(assistant(usage(2, 17221, 0)) as never);
  controller.emit(assistant(usage(9, 999, 0), 'claude-haiku-4-5', 'msg_sub', 'toolu_agent') as never);
  controller.emit(result(SONNET) as never);
  const events = [...(await session.pump()), ...(await session.pump())];
  assert.deepEqual(contextEvents(events), [
    { type: 'context_usage', turnId, usedTokens: 17223 },
    { type: 'context_usage', turnId, usedTokens: 17223, windowTokens: 1000000 },
  ]);
  const gauge = events.map((event) => event.type).lastIndexOf('context_usage');
  const completed = events.findIndex((event) => event.type === 'turn_completed');
  assert.ok(gauge !== -1 && gauge < completed, JSON.stringify(events.map((event) => event.type)));
  session.close();
});

test('through a session: the usage on a message_start counts, so an interrupted response still moves the gauge', async () => {
  const { query, controller } = makeFakeQuery();
  const session = createSession({ cwd: '/tmp/project', policy: { ...POLICY, streaming: 'partial' } }, () => query);
  const turnId = session.sendTurn('hi').turnId;
  controller.emit({ type: 'stream_event', parent_tool_use_id: null, event: { type: 'message_start', message: { id: 'msg_1', model: 'claude-sonnet-5', usage: usage(3, 0, 40000) } } } as never);
  controller.emit({ type: 'stream_event', parent_tool_use_id: 'toolu_agent', event: { type: 'message_start', message: { id: 'msg_2', model: 'claude-sonnet-5', usage: usage(3, 0, 9) } } } as never);
  controller.emit(result(SONNET) as never);
  const events = [...(await session.pump()), ...(await session.pump())];
  assert.deepEqual(contextEvents(events), [
    { type: 'context_usage', turnId, usedTokens: 40003 },
    { type: 'context_usage', turnId, usedTokens: 40003, windowTokens: 1000000 },
  ]);
  session.close();
});

test('through a session: a result with no open turn reports after the TurnStarted the tracker opens, before its TurnCompleted', async () => {
  const { query, controller } = makeFakeQuery();
  const session = createSession({ cwd: '/tmp/project', policy: POLICY }, () => query);
  session.sendTurn('hi');
  controller.emit(assistant(usage(2, 17221, 0)) as never);
  controller.emit({ ...result({}), num_turns: 1 } as never);
  await session.pump();
  await session.pump();
  controller.emit(result(SONNET) as never);
  const events = [...(await session.pump()), ...(await session.pump())];
  const types = events.map((event) => event.type);
  const gauge = types.indexOf('context_usage');
  const started = types.indexOf('turn_started');
  const completed = types.indexOf('turn_completed');
  assert.ok(started !== -1 && started < gauge && gauge < completed, JSON.stringify(types));
  const event = events[gauge]!;
  const done = events[completed]!;
  assert.equal(event.type === 'context_usage' && done.type === 'turn_completed' && event.turnId === done.turnId, true);
  assert.ok(events.every((event) => event.type !== 'context_usage' || event.turnId !== ''), 'never an empty turn id');
  session.close();
});

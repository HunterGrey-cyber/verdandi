import { test } from 'node:test';
import assert from 'node:assert/strict';
import { makeFakeQuery } from './fakeQuery.js';
import { createSession } from '../src/session.js';
import { ApiRequestProgressReader, THINKING_TOKENS_STEP } from '../src/apiRequestProgress.js';
import type { ClaudeHostPolicy, ClaudeRuntimeEvent } from '../src/types.js';

/**
 * Where the main thread's API request stands, read from the CLI's frames: a host cannot otherwise tell
 * "the API has not answered" from "the model is thinking" (a thinking block under `display: "updates"`
 * streams only token estimates, which carry no text).
 */

const PARTIAL: ClaudeHostPolicy = { configuration: 'native', permissions: 'bypass', persistence: 'ephemeral', executable: 'host_cli', toolPolicy: { unrestricted: true }, streaming: 'partial' };
const COMPLETE: ClaudeHostPolicy = { ...PARTIAL, streaming: 'complete' };

const requesting = (fields: Record<string, unknown> = {}) => ({ type: 'system', subtype: 'status', status: 'requesting', ...fields });
const stream = (event: Record<string, unknown>, parent: string | null = null) => ({ type: 'stream_event', parent_tool_use_id: parent, event });
const messageStart = (parent: string | null = null) => stream({ type: 'message_start', message: { id: 'msg_1' } }, parent);
const thinkingStart = (parent: string | null = null) => stream({ type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '' } }, parent);
const textStart = (index = 0, parent: string | null = null) => stream({ type: 'content_block_start', index, content_block: { type: 'text', text: '' } }, parent);
const toolUseStart = (index = 1, parent: string | null = null) => stream({ type: 'content_block_start', index, content_block: { type: 'tool_use', id: 'toolu_1', name: 'Read' } }, parent);
const redactedThinkingStart = (index = 0, parent: string | null = null) => stream({ type: 'content_block_start', index, content_block: { type: 'redacted_thinking' } }, parent);
const estimate = (tokens: unknown, parent: string | null = null) => stream({ type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', estimated_tokens: tokens } }, parent);
const blockStop = (index = 0, parent: string | null = null) => stream({ type: 'content_block_stop', index }, parent);
const messageStop = (parent: string | null = null) => stream({ type: 'message_stop' }, parent);
const apiRetry = (fields: Record<string, unknown> = {}) => ({ type: 'system', subtype: 'api_retry', attempt: 1, ...fields });
const turnResult = (fields: Record<string, unknown> = {}) => ({ type: 'result', subtype: 'success', is_error: false, result: '', stop_reason: 'end_turn', ...fields });

test('the reader names each stage from the frame that shows it', () => {
  const reader = new ApiRequestProgressReader();
  assert.deepEqual(reader.read(requesting()), { stage: 'requesting' });
  assert.deepEqual(reader.read(messageStart()), { stage: 'responding' });
  assert.deepEqual(reader.read(thinkingStart()), { stage: 'thinking' });
  assert.deepEqual(new ApiRequestProgressReader().read(redactedThinkingStart()), { stage: 'thinking' });
});

test('stages report only when they change, except requesting always reports a new request', () => {
  const reader = new ApiRequestProgressReader();
  assert.deepEqual(reader.read(requesting()), { stage: 'requesting' });
  assert.deepEqual(reader.read(messageStart()), { stage: 'responding' });
  // Text block then tool block in one response gives one responding (already reported on message_start).
  assert.equal(reader.read(textStart(0)), undefined);
  assert.equal(reader.read(toolUseStart(1)), undefined);
  // A new request after responding reports requesting again, and its response reports responding again.
  assert.deepEqual(reader.read(requesting()), { stage: 'requesting' });
  assert.deepEqual(reader.read(textStart(0)), { stage: 'responding' });
  assert.equal(reader.read(toolUseStart(1)), undefined);
  assert.deepEqual(reader.read(requesting()), { stage: 'requesting' });
  assert.deepEqual(reader.read(requesting()), { stage: 'requesting' });
  // thinking -> text -> thinking reports thinking, responding, thinking.
  assert.deepEqual(reader.read(thinkingStart()), { stage: 'thinking' });
  assert.equal(reader.read(redactedThinkingStart(1)), undefined);
  assert.deepEqual(reader.read(textStart(2)), { stage: 'responding' });
  assert.deepEqual(reader.read(thinkingStart()), { stage: 'thinking' });
});

test('a non-thinking block start reports responding and resets the thinking tally', () => {
  const reader = new ApiRequestProgressReader();
  assert.deepEqual(reader.read(thinkingStart()), { stage: 'thinking' });
  assert.equal(reader.read(estimate(600)), undefined);
  assert.deepEqual(reader.read(toolUseStart(1)), { stage: 'responding' });
  assert.equal(reader.read(textStart(2)), undefined);
  // A later thinking block counts from zero again.
  assert.deepEqual(reader.read(thinkingStart()), { stage: 'thinking' });
  assert.equal(reader.read(estimate(600)), undefined);
  assert.deepEqual(reader.read(estimate(400)), { stage: 'thinking', thinkingTokens: 1000 });
});

test('thinking token estimates count only inside a thinking block', () => {
  const reader = new ApiRequestProgressReader();
  // Before any thinking block start.
  assert.equal(reader.read(estimate(1500)), undefined);
  // After a non-thinking block start following a thinking block.
  assert.deepEqual(reader.read(thinkingStart()), { stage: 'thinking' });
  assert.equal(reader.read(estimate(600)), undefined);
  assert.deepEqual(reader.read(textStart(1)), { stage: 'responding' });
  assert.equal(reader.read(estimate(1500)), undefined);
  // After message_start following a thinking block.
  assert.deepEqual(reader.read(thinkingStart()), { stage: 'thinking' });
  assert.deepEqual(reader.read(messageStart()), { stage: 'responding' });
  assert.equal(reader.read(estimate(1500)), undefined);
  // After requesting following a thinking block.
  assert.deepEqual(reader.read(thinkingStart()), { stage: 'thinking' });
  assert.deepEqual(reader.read(requesting()), { stage: 'requesting' });
  assert.equal(reader.read(estimate(1500)), undefined);
  // Inside a redacted_thinking block.
  assert.deepEqual(reader.read(redactedThinkingStart()), { stage: 'thinking' });
  assert.deepEqual(reader.read(estimate(1000)), { stage: 'thinking', thinkingTokens: 1000 });
});

test('api_retry starts a new attempt so responding is reported again on the retry', () => {
  const reader = new ApiRequestProgressReader();
  assert.deepEqual(reader.read(requesting()), { stage: 'requesting' });
  assert.deepEqual(reader.read(messageStart()), { stage: 'responding' });
  assert.equal(reader.read(textStart(0)), undefined);
  assert.equal(reader.read(apiRetry()), undefined);
  assert.deepEqual(reader.read(messageStart()), { stage: 'responding' });
  assert.equal(reader.read(toolUseStart(1)), undefined);
});

test('result starts a new turn so a following message_start without requesting reports responding', () => {
  const reader = new ApiRequestProgressReader();
  assert.deepEqual(reader.read(requesting()), { stage: 'requesting' });
  assert.deepEqual(reader.read(messageStart()), { stage: 'responding' });
  assert.equal(reader.read(turnResult()), undefined);
  assert.deepEqual(reader.read(messageStart()), { stage: 'responding' });
  // result while thinking also resets stage and thinking state.
  assert.deepEqual(reader.read(thinkingStart()), { stage: 'thinking' });
  assert.equal(reader.read(estimate(700)), undefined);
  assert.equal(reader.read(turnResult()), undefined);
  assert.equal(reader.read(estimate(400)), undefined);
  assert.deepEqual(reader.read(thinkingStart()), { stage: 'thinking' });
  assert.equal(reader.read(estimate(400)), undefined);
  assert.deepEqual(reader.read(estimate(600)), { stage: 'thinking', thinkingTokens: 1000 });
});

test('api_retry while thinking resets stage and thinking tally for the next attempt', () => {
  const reader = new ApiRequestProgressReader();
  assert.deepEqual(reader.read(thinkingStart()), { stage: 'thinking' });
  assert.equal(reader.read(estimate(700)), undefined);
  assert.equal(reader.read(apiRetry()), undefined);
  assert.equal(reader.read(estimate(400)), undefined);
  assert.deepEqual(reader.read(thinkingStart()), { stage: 'thinking' });
  assert.equal(reader.read(estimate(400)), undefined);
  assert.deepEqual(reader.read(estimate(600)), { stage: 'thinking', thinkingTokens: 1000 });
});

test('content_block_stop ends the thinking block so later estimates are ignored', () => {
  const reader = new ApiRequestProgressReader();
  assert.deepEqual(reader.read(thinkingStart()), { stage: 'thinking' });
  assert.equal(reader.read(estimate(700)), undefined);
  assert.equal(reader.read(blockStop(0)), undefined);
  assert.equal(reader.read(estimate(400)), undefined);
  assert.equal(reader.read(estimate(1500)), undefined);
});

test('message_stop ends the thinking block so later estimates are ignored', () => {
  const reader = new ApiRequestProgressReader();
  assert.deepEqual(reader.read(thinkingStart()), { stage: 'thinking' });
  assert.equal(reader.read(estimate(700)), undefined);
  assert.equal(reader.read(messageStop()), undefined);
  assert.equal(reader.read(estimate(400)), undefined);
  assert.equal(reader.read(estimate(1500)), undefined);
});

test('frames that say nothing about the request are not reported', () => {
  const reader = new ApiRequestProgressReader();
  for (const raw of [
    { type: 'system', subtype: 'status', status: 'compacting' },
    { type: 'system', subtype: 'status', status: null },
    { type: 'system', subtype: 'api_retry', attempt: 1 },
    stream({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'x' } }),
    stream({ type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'some text' } }),
    stream({ type: 'message_stop' }),
    { type: 'assistant', message: { content: [] } },
  ]) {
    assert.equal(reader.read(raw), undefined, JSON.stringify(raw));
  }
});

test('thinking token estimates are summed per block and reported on each step crossing', () => {
  const reader = new ApiRequestProgressReader();
  reader.read(thinkingStart());
  assert.equal(reader.read(estimate(400)), undefined);
  assert.equal(reader.read(estimate(500)), undefined);
  assert.deepEqual(reader.read(estimate(300)), { stage: 'thinking', thinkingTokens: 1200 });
  assert.equal(reader.read(estimate(700)), undefined);
  assert.deepEqual(reader.read(estimate(2000)), { stage: 'thinking', thinkingTokens: 3900 });
  // A new consecutive thinking block stays in thinking without re-reporting the stage, and counts from zero again.
  assert.equal(reader.read(thinkingStart()), undefined);
  assert.equal(reader.read(estimate(THINKING_TOKENS_STEP - 1)), undefined);
  assert.deepEqual(reader.read(estimate(1)), { stage: 'thinking', thinkingTokens: THINKING_TOKENS_STEP });
});

test('a malformed or overflowing estimate is ignored, keeping the running sum', () => {
  const reader = new ApiRequestProgressReader();
  reader.read(thinkingStart());
  for (const bad of ['1000', -5000, -1, 0, Number.MAX_SAFE_INTEGER + 1, 1e20, Number.NaN, Number.POSITIVE_INFINITY, null, undefined]) {
    assert.equal(reader.read(estimate(bad)), undefined, String(bad));
  }
  assert.equal(reader.read(estimate(600)), undefined);
  // An estimate that would carry the sum past MAX_SAFE_INTEGER is ignored, and a later small one counts against 600.
  assert.equal(reader.read(estimate(Number.MAX_SAFE_INTEGER - 500)), undefined);
  assert.deepEqual(reader.read(estimate(400)), { stage: 'thinking', thinkingTokens: 1000 });

  // A sum near MAX_SAFE_INTEGER ignores an overflowing delta and still accepts one that stays within MAX_SAFE_INTEGER.
  const nearLimit = new ApiRequestProgressReader();
  nearLimit.read(thinkingStart());
  assert.deepEqual(nearLimit.read(estimate(Number.MAX_SAFE_INTEGER - 1500)), { stage: 'thinking', thinkingTokens: Number.MAX_SAFE_INTEGER - 1500 });
  assert.equal(nearLimit.read(estimate(2000)), undefined);
  assert.deepEqual(nearLimit.read(estimate(1000)), { stage: 'thinking', thinkingTokens: Number.MAX_SAFE_INTEGER - 500 });

  const atLimit = new ApiRequestProgressReader();
  atLimit.read(thinkingStart());
  assert.deepEqual(atLimit.read(estimate(Number.MAX_SAFE_INTEGER)), { stage: 'thinking', thinkingTokens: Number.MAX_SAFE_INTEGER });
  assert.equal(atLimit.read(estimate(1)), undefined);
});

function progress(events: ClaudeRuntimeEvent[]) {
  return events.filter((event) => event.type === 'api_request_progress');
}

test('through a session: the main thread reports request, response and thinking, on the open turn', async () => {
  const { query, controller } = makeFakeQuery();
  const session = createSession({ cwd: '/tmp/project', policy: PARTIAL }, () => query);
  const turnId = session.sendTurn('hi').turnId;
  controller.emit(requesting() as never);
  controller.emit(messageStart() as never);
  controller.emit(thinkingStart() as never);
  controller.emit(estimate(1500) as never);
  const events = [...(await session.pump()), ...(await session.pump())];
  assert.deepEqual(progress(events), [
    { type: 'api_request_progress', turnId, stage: 'requesting' },
    { type: 'api_request_progress', turnId, stage: 'responding' },
    { type: 'api_request_progress', turnId, stage: 'thinking' },
    { type: 'api_request_progress', turnId, stage: 'thinking', thinkingTokens: 1500 },
  ]);
  // The requesting status still reaches the host as the notice it always was, ahead of the report.
  const notice = events.findIndex((event) => event.type === 'provider_notice' && event.kind === 'system' && event.subtype === 'status');
  const report = events.findIndex((event) => event.type === 'api_request_progress');
  assert.ok(notice !== -1 && notice < report, JSON.stringify(events.map((event) => event.type)));
  session.close();
});

test('through a session: a subagent\'s stream reports nothing', async () => {
  const { query, controller } = makeFakeQuery();
  const session = createSession({ cwd: '/tmp/project', policy: PARTIAL }, () => query);
  session.sendTurn('hi');
  controller.emit(messageStart('toolu_agent') as never);
  controller.emit(thinkingStart('toolu_agent') as never);
  controller.emit(estimate(5000, 'toolu_agent') as never);
  controller.emit(requesting({ parent_tool_use_id: 'toolu_agent' }) as never);
  const events = [...(await session.pump()), ...(await session.pump())];
  assert.deepEqual(progress(events), []);
  session.close();
});

test('through a session: a session without partial streaming emits no api_request_progress', async () => {
  const { query, controller } = makeFakeQuery();
  const session = createSession({ cwd: '/tmp/project', policy: COMPLETE }, () => query);
  session.sendTurn('hi');
  controller.emit(requesting() as never);
  controller.emit(messageStart() as never);
  controller.emit(thinkingStart() as never);
  controller.emit(estimate(1500) as never);
  controller.emit(toolUseStart(1) as never);
  const events = [...(await session.pump()), ...(await session.pump())];
  assert.deepEqual(progress(events), []);
  // The requesting status still reaches the host as the provider notice it always was.
  assert.ok(events.some((event) => event.type === 'provider_notice' && event.kind === 'system' && event.subtype === 'status'));
  session.close();
});

test('through a session: requesting with no open turn opens a CLI turn before the notice and progress', async () => {
  const { query, controller } = makeFakeQuery();
  const session = createSession({ cwd: '/tmp/project', policy: PARTIAL }, () => query);
  controller.emit(requesting() as never);
  const events = [...(await session.pump()), ...(await session.pump())];
  const started = events.findIndex((event) => event.type === 'turn_started');
  const notice = events.findIndex((event) => event.type === 'provider_notice' && event.kind === 'system' && event.subtype === 'status');
  const report = events.findIndex((event) => event.type === 'api_request_progress');
  assert.ok(started !== -1 && notice === started + 1 && report === notice + 1, JSON.stringify(events.map((event) => event.type)));
  const turnEvent = events[started]!;
  assert.equal(turnEvent.type, 'turn_started');
  assert.equal(turnEvent.origin, 'cli');
  assert.notEqual(turnEvent.turnId, '');
  assert.deepEqual(events[report], { type: 'api_request_progress', turnId: turnEvent.turnId, stage: 'requesting' });
  session.close();
});

test('through a session: api_retry and result reset stage memory across retries and turns', async () => {
  const { query, controller } = makeFakeQuery();
  const session = createSession({ cwd: '/tmp/project', policy: PARTIAL }, () => query);
  const firstTurn = session.sendTurn('first').turnId;
  controller.emit(requesting() as never);
  controller.emit(messageStart() as never);
  controller.emit(textStart(0) as never);
  controller.emit(apiRetry() as never);
  controller.emit(messageStart() as never);
  controller.emit(toolUseStart(1) as never);
  controller.emit(turnResult() as never);
  const firstEvents = [...(await session.pump()), ...(await session.pump())];

  const secondTurn = session.sendTurn('second').turnId;
  controller.emit(messageStart() as never);
  const secondEvents = [...(await session.pump()), ...(await session.pump())];

  assert.deepEqual(progress([...firstEvents, ...secondEvents]), [
    { type: 'api_request_progress', turnId: firstTurn, stage: 'requesting' },
    { type: 'api_request_progress', turnId: firstTurn, stage: 'responding' },
    { type: 'api_request_progress', turnId: firstTurn, stage: 'responding' },
    { type: 'api_request_progress', turnId: secondTurn, stage: 'responding' },
  ]);
  session.close();
});

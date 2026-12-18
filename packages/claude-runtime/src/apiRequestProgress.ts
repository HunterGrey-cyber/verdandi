import type { ApiRequestStage } from './types.js';

/** A thinking block's running estimate is reported each time it crosses a multiple of this step. */
export const THINKING_TOKENS_STEP = 1000;

/**
 * Where the main thread's API request stands, read from one CLI frame: the CLI sent a request
 * (`system/status: requesting`), the API answered (`message_start`) or moved on to a non-thinking
 * block (`content_block_start`), or a thinking block started or reported progress. The CLI's thinking
 * deltas under `display: "updates"` carry only an `estimated_tokens` count and no text, so without
 * this a host sees nothing while the model thinks.
 *
 * Stage memory covers one attempt: `requesting` always reports and starts a new attempt, while
 * `responding` and `thinking` without tokens report only when the stage differs from the last one
 * reported in the current attempt. `system/api_retry` and `result` clear the stage memory and
 * thinking state (reporting nothing) so a retry attempt and a new turn start anew. Thinking token
 * estimates count only inside a thinking block, from its start to its stop (`content_block_stop` or
 * `message_stop`), ignore any delta that would carry the running sum past `Number.MAX_SAFE_INTEGER`,
 * and report each time the block's running sum crosses a multiple of `THINKING_TOKENS_STEP` (each
 * report takes a slot in the session's replay ring). The caller passes only main-thread frames of a
 * partially streaming session.
 */
export class ApiRequestProgressReader {
  private lastStage: ApiRequestStage | undefined;
  private inThinkingBlock = false;
  private thinkingTokens = 0;
  private reportedStep = 0;

  /** The stage this frame reports, with the thinking estimate when it has one; `undefined` for a frame
   * that says nothing about the request or repeats the current stage. */
  read(raw: Record<string, unknown>): { stage: ApiRequestStage; thinkingTokens?: number } | undefined {
    if (raw.type === 'system') {
      if (raw.subtype === 'api_retry') {
        this.lastStage = undefined;
        this.resetThinking();
        return undefined;
      }
      if (raw.subtype !== 'status' || raw.status !== 'requesting') return undefined;
      this.resetThinking();
      this.lastStage = 'requesting';
      return { stage: 'requesting' };
    }
    if (raw.type === 'result') {
      this.lastStage = undefined;
      this.resetThinking();
      return undefined;
    }
    if (raw.type !== 'stream_event') return undefined;
    const event = record(raw.event);
    switch (event?.type) {
      case 'message_start':
        this.resetThinking();
        return this.reportIfChanged('responding');
      case 'content_block_start': {
        const block = record(event.content_block);
        if (typeof block?.type !== 'string' || block.type === '') return undefined;
        this.resetThinking();
        if (block.type === 'thinking' || block.type === 'redacted_thinking') {
          this.inThinkingBlock = true;
          return this.reportIfChanged('thinking');
        }
        return this.reportIfChanged('responding');
      }
      case 'content_block_delta': {
        if (!this.inThinkingBlock) return undefined;
        const delta = record(event.delta);
        if (delta?.type !== 'thinking_delta') return undefined;
        const estimate = delta.estimated_tokens;
        if (typeof estimate !== 'number' || !Number.isFinite(estimate) || estimate <= 0) return undefined;
        const tokens = Math.round(estimate);
        if (tokens > Number.MAX_SAFE_INTEGER - this.thinkingTokens) return undefined;
        this.thinkingTokens += tokens;
        const step = Math.floor(this.thinkingTokens / THINKING_TOKENS_STEP);
        if (step <= this.reportedStep) return undefined;
        this.reportedStep = step;
        return { stage: 'thinking', thinkingTokens: this.thinkingTokens };
      }
      case 'content_block_stop':
      case 'message_stop':
        this.resetThinking();
        return undefined;
      default:
        return undefined;
    }
  }

  private reportIfChanged(stage: ApiRequestStage): { stage: ApiRequestStage } | undefined {
    if (this.lastStage === stage) return undefined;
    this.lastStage = stage;
    return { stage };
  }

  private resetThinking(): void {
    this.inThinkingBlock = false;
    this.thinkingTokens = 0;
    this.reportedStep = 0;
  }
}

function record(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

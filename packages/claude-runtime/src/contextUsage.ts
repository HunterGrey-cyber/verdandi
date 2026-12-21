type Raw = Record<string, unknown>;
const record = (value: unknown): Raw | undefined =>
  typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Raw : undefined;
const count = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;

/** At most this many models' context windows are remembered per session; the oldest learned goes first. */
export const MAX_REMEMBERED_WINDOWS = 32;

/** One report: the main thread's prompt size, with its model's window when known. */
export type ContextUsageReport = { usedTokens: number; windowTokens?: number };

/**
 * How full the main thread's context is, read from the CLI's own frames with no extra request: each
 * main-thread API request's `usage` (on the response's `message_start` stream event when the session
 * streams partially, and on each complete `assistant` message), whose uncached input plus cache writes
 * and reads is the prompt the model saw; a compaction's `post_tokens`, the prompt that is left; and a
 * `result`'s `modelUsage[model].contextWindow`, each model's window. The window is remembered per model
 * (the `modelUsage` key, and its `canonicalModel` where no key of that result has that name), so after
 * the first result every request reports both numbers. The response's own output is not counted, so the
 * figure is lower than the CLI's `/context` after a long reply.
 *
 * Every read returns a candidate; the caller passes the one it sends to `sent`, and a candidate equal
 * to the last one sent is not returned at all (the SDK sends one `assistant` message per content block
 * of the same API response, each with that response's usage). A frame without a usable usage (no
 * counter is a safe non-negative integer, all are zero, or the CLI's own `<synthetic>` model) leaves the
 * last reading standing. The caller passes only main-thread frames: a subagent's requests fill a
 * different context.
 */
export class ContextUsageReader {
  private readonly windows = new Map<string, number>();
  private model: string | undefined;
  private used: number | undefined;
  private last: ContextUsageReport | undefined;

  /** A main-thread `assistant` message, or the `message` of a main-thread `message_start` stream event. */
  fromMessage(message: unknown): ContextUsageReport | undefined {
    const value = record(message);
    const usage = record(value?.usage);
    if (value === undefined || usage === undefined || value.model === '<synthetic>') return undefined;
    const parts = [usage.input_tokens, usage.cache_creation_input_tokens, usage.cache_read_input_tokens].filter(count);
    const used = parts.reduce((sum, part) => sum + part, 0);
    if (used === 0 || !Number.isSafeInteger(used)) return undefined;
    this.model = typeof value.model === 'string' && value.model !== '' ? value.model : undefined;
    this.used = used;
    return this.candidate();
  }

  /** A main-thread `system/compact_boundary`: the prompt left after compaction, when it says. */
  fromCompaction(raw: Raw): ContextUsageReport | undefined {
    const post = record(raw.compact_metadata)?.post_tokens;
    if (!count(post) || post === 0) return undefined;
    this.used = post;
    return this.candidate();
  }

  /** A main-thread `result`: learns the windows its `modelUsage` names, then the latest reading again if
   * that gave it a window (or a different one); `undefined` otherwise. */
  fromResult(raw: Raw): ContextUsageReport | undefined {
    const models = record(raw.modelUsage);
    if (models !== undefined) {
      const named = new Map<string, number>();
      const aliases = new Map<string, number>();
      const keys = new Set(Object.keys(models));
      for (const [key, value] of Object.entries(models)) {
        const entry = record(value);
        const window = entry?.contextWindow;
        if (!count(window) || window === 0) continue;
        named.set(key, window);
        if (typeof entry?.canonicalModel === 'string' && entry.canonicalModel !== '') aliases.set(entry.canonicalModel, window);
      }
      // An exact key wins over another entry's canonical name, even one without a usable window; the
      // latest request's model is learned last and the bound never evicts it.
      for (const [alias, window] of aliases) if (!keys.has(alias)) named.set(alias, window);
      for (const [model, window] of named) if (model !== this.model) this.remember(model, window);
      if (this.model !== undefined && named.has(this.model)) this.remember(this.model, named.get(this.model)!);
    }
    return this.used === undefined ? undefined : this.candidate();
  }

  /** The model was changed (SetModel): a window learned under the same id may not hold for the new
   * setting, so no window is reported until a result names one again. A result of a turn that was
   * running when the model changed may still name the old setting's window; the next one corrects it. */
  forgetWindows(): void {
    this.windows.clear();
  }

  /** The conversation was cleared: the reading is gone, and the next request reports whatever it is. */
  reset(): void {
    this.used = undefined;
    this.last = undefined;
  }

  /** The caller sent this report. */
  sent(report: ContextUsageReport): void {
    this.last = report;
  }

  private remember(model: string, window: number): void {
    this.windows.delete(model);
    this.windows.set(model, window);
    if (this.windows.size > MAX_REMEMBERED_WINDOWS) {
      // The oldest learned goes, never the latest request's model.
      for (const key of this.windows.keys()) {
        if (key !== this.model) {
          this.windows.delete(key);
          break;
        }
      }
    }
  }

  private candidate(): ContextUsageReport | undefined {
    const usedTokens = this.used!;
    const windowTokens = this.model === undefined ? undefined : this.windows.get(this.model);
    if (this.last !== undefined && this.last.usedTokens === usedTokens && this.last.windowTokens === windowTokens) return undefined;
    return windowTokens === undefined ? { usedTokens } : { usedTokens, windowTokens };
  }
}

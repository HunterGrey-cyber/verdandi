import type { ClaudeAccount } from './account.js';
import type { ClientTools } from './clientTools.js';
import type { ExtraMcpServers } from './extraMcpServers.js';
import type { SettingSource } from '@anthropic-ai/claude-agent-sdk';

/**
 * Provider-neutral-shaped (per design doc §9.6/§10.2) but this package is explicitly the
 * Claude-concrete runtime (design doc §5.1) -- Claude-specific fields stay named as such rather
 * than laundered into artificially generic names.
 */

export type ClaudeHostPolicy = {
  configuration: 'native' | 'isolated';
  permissions: 'interactive' | 'verdandi_rules' | 'bypass';
  persistence: 'host_cli' | 'ephemeral' | 'external_store';
  executable: 'host_cli' | 'sdk_bundled';
  /** `'partial'` asks the SDK for `includePartialMessages`, turning assistant text into many small
   * `text_delta` events as it is produced instead of one per completed content block. Optional so
   * every existing caller keeps `'complete'` behavior without being edited. */
  streaming?: 'complete' | 'partial';
  /** Overrides the settings-tier half of `configuration` -- and ONLY that half. `undefined` (the
   * shipped default) means defer to `configuration` entirely: `native` -> user+project+local,
   * `isolated` -> none. `[]` means load no filesystem settings tiers, stated rather than defaulted.
   *
   * The other half of `configuration` (strictMcpConfig, mcpServers, settings.autoMemoryEnabled,
   * CLAUDE_CODE_DISABLE_AUTO_MEMORY) is untouched by this field and has no other expression, which
   * is why this is an override rather than a replacement -- see `policyToBaseOptions`.
   *
   * Typed as the SDK's own `SettingSource` union so `options.settingSources = policy.settingSources`
   * needs nothing in between that could get it wrong.
   *
   * NOT containment: this governs automatic inheritance, not reachability. A session with `Read` or
   * `Bash` can still read `~/.claude/settings.json` whether or not that tier was loaded, and the SDK
   * states that even `[]` still reads the managed-settings policy tier from disk. */
  settingSources?: SettingSource[];
  /** A static, session-lifetime tool prefilter applied at session construction, on top of (not
   * instead of) the per-call PreToolUse gate that `permissions` selects.
   *
   * ### `deny` IS A CONFIGURATION BOUNDARY, NOT A CONTAINMENT BOUNDARY
   *
   * It shrinks the default attack surface. It does not contain a model that wants out. `deny` is
   * the one lever here the model cannot widen -- the SDK's `Options.disallowedTools` doc says those
   * tools "will be removed from the model's context and cannot be used, even if they would otherwise
   * be allowed" -- and that is still only a claim about which tool NAMES exist, not about what the
   * session can reach: a denied `Bash` alongside an allowed `Write` still reaches the filesystem.
   *
   * The real containment boundary is the PreToolUse hook under `interactive`/`verdandi_rules`, whose
   * decisions come from out of process and fail closed. Under `bypass` that hook is not installed at
   * all and no `toolPolicy` makes it exist -- which is exactly why `usesDefaultBypassDeny` and its
   * announced conservative default are here. Read a deny list as "the session was not handed X by
   * default", never as "the session cannot do X".
   *
   * `allow: undefined` vs `allow: []` is load-bearing and must survive every mapping layer:
   * `undefined` means "do not touch the base tool set", `[]` means the SDK's documented
   * "Disable all built-in tools". See `policyToBaseOptions` for where each one lands.
   *
   * `unrestricted` is the STATED form of "no restriction at all", and the only thing that takes the
   * conservative bypass floor off without narrowing something. Before it existed, a caller that
   * wanted every tool had to claim it wanted something narrower -- see `usesDefaultBypassDeny`.
   * `false` and absent mean the same thing (it arrives from a proto3 scalar, which is `false`
   * whenever the sender never heard of the field), so the predicate tests for `true`, never for
   * presence.
   *
   * `initCheck` says what happens when system/init's tool list does not match `allow` (see
   * `InitCheckMode`). It belongs to the allow list and means nothing without one, so `createSession`
   * refuses it when `allow` is absent. */
  toolPolicy?: { deny?: string[]; allow?: string[]; unrestricted?: boolean; initCheck?: InitCheckMode };
  /** Opt-in: a GATED session may later be switched to `bypass` by `setPermissionMode`. Launches the
   * CLI with `allowDangerouslySkipPermissions` (`--allow-dangerously-skip-permissions`), which the
   * CLI refuses to start with as root/sudo unless IS_SANDBOX=1 -- the reason it is not on by
   * default. Ignored for a session created under `bypass`. See the proto field of the same name. */
  permissionModeSwitchable?: boolean;
  /** Opt-in, and only for an `interactive` session: route the CLI's OWN permission prompts to the
   * host. Such a session gets an SDK `canUseTool` callback, so an ask the CLI raises after the
   * PreToolUse gate already allowed the call -- its sensitive-file safety check on `.git/`,
   * `.claude/` and the like, which no hook allow and no session rule silences -- becomes a
   * `permission_requested` with `origin: 'provider_prompt'` and the CLI's own reason, instead of a
   * refusal nobody was asked about. It also disallows `PROVIDER_PROMPT_TOOL_DENY`, the three tools
   * the CLI adds once the SDK passes it `--permission-prompt-tool stdio`, so the model's tool set is
   * the one it had without the flag. Tested for `true`, like `permissionModeSwitchable`; ignored under
   * `verdandi_rules` and `bypass`. See `usesProviderPermissionPrompts` and the proto field. */
  providerPermissionPrompts?: boolean;
  /** The CLI's own permission mode under the PreToolUse gate. `undefined` -- what every caller that
   * predates the field passes -- is exactly the behaviour before it existed: the CLI runs `default`
   * (or `bypassPermissions` under `bypass`) and no `permission_denied` event is ever produced.
   *
   * - `'default'`: the CLI mode is the same as `undefined`; stating it opts the session into
   *   `permission_denied` events (see `permissionDeniedEventsFor`).
   * - `'auto'`: the CLI runs its own `auto` mode, so a call the host DEFERS (`resolvePermission`
   *   with `defer`) is decided by the CLI's auto-mode classifier. The gate is still installed and
   *   still asks the host about every call first. Only valid with `permissions: 'interactive'` and
   *   without `permissionModeSwitchable` -- see `cliPermissionModeProblem`. */
  cliPermissionMode?: CliPermissionMode;
  /** Opt-in: the host can stop one background task at a time (`stopTask`), so the CLI is told so
   * (`perTaskStopAffordance`) and an interrupt then spares background agents and workflows.
   * `undefined` and `false` change nothing. See the proto field `per_task_stop`. */
  perTaskStop?: boolean;
};

/** See `ClaudeHostPolicy.cliPermissionMode`. */
export type CliPermissionMode = 'default' | 'auto';

/**
 * What a session does with an explicit allow list once system/init reports the tools the CLI built.
 *
 * - `verify` (and an absent `initCheck`, which means the same): any tool beyond the list (plus the
 *   structured-output carrier and the `mcp__<server>__` tools of the session's extra MCP servers), any
 *   named tool missing, no tools list at all, or MCP servers other than exactly the extra ones (each
 *   `connected` with a tool; none at all when there are none) closes the session with
 *   `tool_policy_violation` right after the session_ready that showed it.
 * - `report_only`: the session_ready still carries `initFingerprint`, and nothing is closed; the
 *   caller compares it with what it asked for. `allow` still becomes `Options.tools` exactly as under
 *   `verify`.
 *
 * Either way the check can only detect and terminate. system/init is sent once the first turn's
 * message has reached the CLI, so the model is already running, and under `bypass` (no PreToolUse
 * gate) a tool call that starts before the close runs. Preventing a call needs a gate.
 */
export type InitCheckMode = 'verify' | 'report_only';

/** `Options.disallowedTools` and `Options.tools` exactly as a session handed them to the SDK, recorded
 * when the session was created. `tools` is absent when the session left the base tool set alone. */
export type EffectiveToolOptions = {
  disallowedTools: string[];
  tools?: string[];
};

/** What a session handed the SDK about its setting tiers, and the profile it ran under, recorded when
 * the session was created: `settingSources` is `Options.settingSources` exactly as `queryFn` received
 * it, `configuration` the policy's own value. */
export type EffectiveSessionOptions = {
  settingSources: SettingSource[];
  configuration: ClaudeHostPolicy['configuration'];
};

export type ClaudeSessionConfig = {
  cwd: string;
  policy: ClaudeHostPolicy;
  /** Optional, host-level rather than per-request: which local Claude account the subprocess
   * authenticates as. Resolved once at sidecar startup and threaded through
   * unchanged, so every session in a process agrees on it. `undefined` -- the shipped default --
   * means nothing is pinned and the subprocess inherits the host environment's own account. */
  account?: ClaudeAccount;
  /** Optional, host-level like `account`: the absolute path (or bare command name) of the machine's
   * own Claude CLI, used only when the policy asks for `executable: 'host_cli'`. Resolved once at
   * sidecar startup so the binary the version gate measured is the binary sessions actually spawn. */
  hostCliPath?: string;
  /** Optional, host-level like `account`: the MCP servers the process that started the sidecar
   * declared (`VERDANDI_CLAUDE_EXTRA_MCP_SERVERS`, see extraMcpServers.ts), merged into every
   * session's `mcpServers`. Resolved once at sidecar startup. `undefined` leaves the options exactly
   * as they were before the variable existed. */
  extraMcpServers?: ExtraMcpServers;
  /** Present when resuming a prior provider session id. Mutually exclusive with starting fresh. */
  resume?: { providerSessionId: string };
  /** When set alongside `resume`, the resumed history is forked to a NEW session id rather than
   * continuing the original (SDK `Options.forkSession`, sdk.d.ts's ForkSession doc comment). */
  fork?: boolean;
  /** SDK `Options.model`: an alias ("sonnet", "opus") or a full model id. `undefined` leaves the
   * CLI default in force. */
  model?: string;
  /** SDK `Options.effort`. `undefined` leaves the CLI default in force. */
  effort?: 'low' | 'medium' | 'high' | 'xhigh' | 'max';
  /**
   * How long the CLI waits for this host to answer a PreToolUse permission before it gives up and
   * aborts the hook call, in seconds. Maps to the SDK's `HookCallbackMatcher.timeout`.
   *
   * `undefined` -- the shipped default -- leaves the CLI's own default in force, which is what has
   * always happened and what production should keep.
   *
   * It exists because the abort path it drives (`permissionBroker`'s `onAbort`, which emits
   * `permission_resolved: expired`) was modelled end to end and never once executed BY THE CLI'S
   * TIMEOUT. The abort path itself has fired for real, but via interrupt -- a different producer
   * reaching the same handler. Without a way to shorten the timeout, verifying the timeout producer
   * means waiting out the CLI default, which is measured only as "longer than 60s" and is not a
   * constant this host can read out of the stripped binary. Named for what it is: the seam that
   * makes that one verification affordable.
   */
  permissionHookTimeoutSeconds?: number;
  /**
   * A full replacement prompt as a plain string. With neither prompt field present the SDK uses
   * its minimal prompt. The sidecar refuses blank replacements; direct kernel calls preserve them.
   * Both prompt fields present are refused before constructing SDK options.
   */
  systemPrompt?: string;
  /** Explicit Claude Code system prompt preset; an absent append requests the unmodified preset. */
  systemPromptPreset?: { append?: string };
  /**
   * SDK `Options.outputFormat`, verbatim in the SDK's own shape. When set, the provider validates
   * the turn's answer against `schema` and returns it as the result message's `structured_output`,
   * which this package reports as `turn_completed.structuredOutput`. `undefined` -- the shipped
   * default -- means a plain-text answer, as before this field existed.
   */
  outputFormat?: { type: 'json_schema'; schema: Record<string, unknown> };
  /**
   * How long the session's `Query.accountInfo()` probe may take before it settles as
   * `accountIdentity: { status: 'unavailable' }`. A completion-shaped session (see
   * `holdsFirstTurnForAccount`) holds its first turn's message for at most this long, then delivers
   * it anyway; any other session never waits on it. `undefined` means
   * DEFAULT_ACCOUNT_INFO_TIMEOUT_MS. A test seam first; production keeps the default.
   */
  accountInfoTimeoutMs?: number;
  /**
   * Interactions the host shows and answers itself. `questions: true` asks for the model's
   * structured questions (AskUserQuestion) as interactions only the user answers
   * (`interactionOptInProblem`); `planMode: true` asks for plan mode, with the model's proposed plan as
   * an interaction of its own (`planOptInProblem`). `undefined` -- what every caller that predates the
   * field passes -- changes nothing.
   */
  clientInteractions?: ClientInteractions;
  /**
   * Tools the host answers itself, served to the CLI as one in-process MCP server. Taken on a fresh
   * session, a resume and a fork alike, and checked by `clientToolsProblem` before a session exists.
   * `undefined` changes nothing.
   */
  clientTools?: ClientTools;
};

/** See `ClaudeSessionConfig.clientInteractions` and the proto message of the same name. `planMode: true`
 * asks for plan mode: the model's `EnterPlanMode` and `ExitPlanMode` are offered, and a plan it proposes
 * reaches the host as an interaction only the person settles (`planOffered`, `planOptInProblem`). */
export type ClientInteractions = { questions: boolean; planMode?: boolean };

/** What `sendTurn` is told about its message beside the text. */
export type SendTurnOptions = {
  /** The host's own id for the message, named back when the CLI reports the message's fate. */
  clientMessageId?: string;
  /** A person typed the text (the proto's `typed_by_person`). */
  typedByPerson?: boolean;
};

/** What `steerTurn` is told about its message beside the text and the ids. */
export type SteerTurnOptions = {
  /** A person typed the text (the proto's `typed_by_person`). */
  typedByPerson?: boolean;
};

/**
 * Which account the provider authenticated as, from the SDK's `Query.accountInfo()`. Every session
 * asks once, at construction. A completion-shaped session (an explicit empty allow list, or an
 * output format) also holds its first turn's message until the answer is in (bounded by
 * `accountInfoTimeoutMs`), so for it this is settled before the provider sees any input. Any other
 * session never waits, and its session_ready carries the answer if it is in by then.
 *
 * `unavailable` means accountInfo() failed, did not answer in time, or -- for a session that does
 * not hold -- had not answered yet when system/init arrived. The session still runs -- whether an
 * unproven identity is acceptable is the host's decision, made on session_ready.
 */
export type AccountIdentity =
  | { status: 'answered'; email: string | null; organization: string | null; subscriptionType: string | null; tokenSource: string | null }
  | { status: 'unavailable'; error: string };

/**
 * Which mechanism raised a `permission_requested`.
 *
 * - `hook`: the session's PreToolUse gate, which asks about every call of a gated session. The only
 *   origin there was before `providerPermissionPrompts`.
 * - `provider_prompt`: the CLI itself, through the SDK's `canUseTool`, after the gate had already
 *   answered. Only a session with `providerPermissionPrompts` raises these, and on the measured CLI
 *   (2.1.283) only for asks the CLI keeps for itself, such as its sensitive-file safety check: a call
 *   the hook allowed raised none (spike variant a). Carries the same `toolUseId` as the hook request
 *   that came first.
 */
export type PermissionOrigin = 'hook' | 'provider_prompt';

/** The user-configured `permissions.ask` rule that forced a provider prompt (SDK `matchedAskRule`). */
export type ProviderMatchedAskRule = { source: string; toolName: string; ruleContent?: string };

export type PermissionOutcome =
  | 'allowed'
  | 'denied'
  | 'cancelled_by_interrupt'
  | 'cancelled_by_session_close'
  | 'provider_failed'
  /** Spec §7.2: the CLI's own hook timeout (or any other abort of that specific hook call) gave
   * up waiting on a decision before one was made. Distinct from `denied` so an audit trail never
   * conflates "a human/policy said no" with "nobody ever answered in time." */
  | 'expired'
  /** The host answered with `defer`: no decision, so the CLI's own permission mode decided the call.
   * Only ever produced by an explicit host answer, never by a timeout, abort or failure -- those
   * all deny. */
  | 'deferred';

/**
 * Design doc §9.6 lists `limit_reached` as a fourth TurnOutcome. This package maps it from the
 * real SDK's `TerminalReason` (sdk.d.ts:8318) only for the values Task 3's own real-CLI
 * verification actually observed meaning a limit was hit (`max_turns`, `blocking_limit`,
 * `rapid_refill_breaker`, `budget_exhausted`) -- see Task 3 Step 4's note on this mapping. Every
 * other TerminalReason this package has not empirically observed maps to `failed`, never silently
 * to `completed`.
 */
export type TurnOutcome = 'completed' | 'interrupted' | 'failed' | 'limit_reached';

/**
 * Token and cost accounting for a turn, summed over the SDK result's `modelUsage` (every model the
 * query pipeline called). Session-CUMULATIVE, as the SDK reports it: in a one-turn session this is
 * that turn's spend. `inputTokens` excludes both cache counters -- "the whole prompt" is
 * `inputTokens + cacheCreationInputTokens + cacheReadInputTokens`.
 */
export type TurnUsage = {
  inputTokens: number;
  outputTokens: number;
  cacheCreationInputTokens: number;
  cacheReadInputTokens: number;
  totalCostUsd: number;
  /** The `modelUsage` key with the most tokens: the model that did the work. */
  model: string;
};

/**
 * What a turn's SDK result message said about how the turn ended, beyond `outcome`. Built by
 * `resultDetail()` from the raw result message. Each field is present only when that message
 * carried it, and ALL of them are absent on a `turn_completed` the session synthesized because no
 * result message ever arrived (provider death, close mid-turn).
 */
export type TurnResultDetail = {
  /** The result message's `subtype`, verbatim ('success', 'error_max_structured_output_retries', ...). */
  resultSubtype?: string;
  /** `terminal_reason`, verbatim ('completed', 'api_error', 'blocking_limit', ...). */
  terminalReason?: string;
  /** `api_error_status`: the HTTP status of the API call that failed the turn, when reported. */
  apiErrorStatus?: number;
  /** `errors`, bounded by `boundErrors` (MAX_RESULT_ERRORS entries of MAX_RESULT_ERROR_CHARS). */
  errors?: string[];
  /** `structured_output`, verbatim: the schema-validated answer of a session with `outputFormat`. */
  structuredOutput?: unknown;
  /** Summed from `modelUsage` by `usageFromModelUsage`; absent when there was nothing usable. */
  usage?: TurnUsage;
};

/** `tool_policy_violation`: the session closed itself because system/init's tools did not match a
 * verified explicit allow list -- see `initToolViolation` and `InitCheckMode`. */
export type SessionCloseReason = 'closed_by_host' | 'provider_exited' | 'provider_failed' | 'tool_policy_violation';

/**
 * What the provider's system/init message reported about the session it actually built, verbatim.
 * Present on session_ready whenever system/init carried a `tools` array; a CLI that stops sending
 * one produces a session_ready WITHOUT this field, which an explicit empty allow list treats as a
 * violation (it cannot be verified) rather than as a pass.
 */
export type InitFingerprint = {
  tools: string[];
  mcpServers: Array<{ name: string; status: string; source?: string }>;
  /** Set when system/init's `mcp_servers` was missing, not an array, or held an entry without a string
   * name: `mcpServers` then lists only what could be read, and a verified session's server check
   * fails rather than trusting it. Not on the wire; the sidecar's own check is where it counts. */
  mcpServersUnreadable?: true;
  /** `apiKeySource`: 'none' for a claude.ai login, 'ANTHROPIC_API_KEY' when an API key is in use. */
  apiKeySource: string | null;
};

/** Why a steered message never reached the model. The first three are the CLI's own terminal
 * `command_lifecycle` states; `session_closed` is the session ending while the message was still
 * waiting. */
export type SteerDropReason = 'cancelled' | 'discarded' | 'refused' | 'session_closed';

/** One slash command the session's CLI offers, as the SDK's `Query.supportedCommands()` reports it. */
export type SlashCommandInfo = {
  /** Without the leading slash. */
  name: string;
  description: string;
  /** e.g. `<file>`; empty when the command takes none. */
  argumentHint: string;
  /** Other names that resolve to this command. */
  aliases: string[];
};

export type ClaudeRuntimeEvent =
  /** `permissionMode` is the mode the PROVIDER actually took, verbatim from the SDK's system/init
   * message, and it is the only place the effective mode is ever stated -- `ClaudeHostPolicy`
   * records what was requested and cannot contradict itself. A consumer that asked for `bypass` and
   * reads anything but `bypassPermissions` here is running weaker than it believes. */
  | {
      type: 'session_ready';
      sessionId: string;
      providerSessionId: string;
      model: string;
      cwd: string;
      permissionMode: string;
      /** Set by the session (not by `translateMessage`) on every session_ready of a session that
       * probed its account -- which is every session `createSession` builds. */
      accountIdentity?: AccountIdentity;
      /** From system/init by `translateMessage`; see InitFingerprint for when it is absent. */
      initFingerprint?: InitFingerprint;
      /** Set by the session (not by `translateMessage`) on every session_ready of a session that
       * recorded the options it was created with -- every session `createSession` builds. */
      effectiveToolOptions?: EffectiveToolOptions;
      /** Set by the session, like `effectiveToolOptions`, and on the same events. */
      effectiveSessionOptions?: EffectiveSessionOptions;
      /** The CLI's own report when its system/init carried one, else the session's last read of its
       * applied settings. Absent when neither said. */
      effort?: string;
    }
  /** `origin` and `cause` are stated by a session that tracks who started each turn; absent, the wire
   * says UNSPECIFIED. `cause` is only ever stated for an `origin` of `cli`. */
  | { type: 'turn_started'; turnId: string; origin?: TurnOrigin; cause?: TurnCause }
  /** `messageId` is the Claude API message id the text belongs to (see TextDelta.message_id in the
   * proto): a change of id between two deltas is a new assistant message. Absent when the provider
   * reported none. `startsBlock` is true on the first delta of a content block (see TextDelta.starts_block):
   * every complete block, and a streamed delta at a block index its message has not produced text under. */
  | { type: 'text_delta'; turnId: string; text: string; messageId?: string; parentToolUseId?: string; startsBlock?: boolean }
  | { type: 'thinking_delta'; turnId: string; text: string; messageId?: string; parentToolUseId?: string }
  /** Where the main thread's API request stands (see ApiRequestProgress in the proto): the CLI sent one
   * (`requesting`), the API answered or moved on from thinking (`responding`), or a thinking block
   * started or reported its running token estimate (`thinking`, with `thinkingTokens` when the CLI
   * gave one). Only on a partially streaming session; never for a subagent. */
  | { type: 'api_request_progress'; turnId: string; stage: ApiRequestStage; thinkingTokens?: number }
  /** How full the main thread's context is as of its latest API request or compaction (see ContextUsage in the proto):
   * that request's prompt size (`usedTokens`: uncached input plus cache writes and reads) and, once a
   * result has named it for the request's model, the model's context window. Never for a subagent. */
  | { type: 'context_usage'; turnId: string; usedTokens: number; windowTokens?: number }
  /** `parentToolUseId` on this and the next three events names the Agent tool call a subagent's frame
   * belongs under; absent for the main thread. */
  | { type: 'tool_call_started'; turnId: string; toolUseId: string; name: string; input: unknown; parentToolUseId?: string }
  | { type: 'tool_call_completed'; turnId: string; toolUseId: string; content: unknown; isError: boolean; parentToolUseId?: string }
  | { type: 'usage_updated'; totalCostUsd: number; numTurns: number }
  /** `origin` says what asked (see PermissionOrigin). The `provider*` fields are the CLI's own words
   * for a `provider_prompt`, verbatim, each absent when the CLI gave none; a `hook` request never
   * carries them. `providerMatchedAskRule` present means a user's `permissions.ask` rule forced this
   * prompt: the SDK's own guidance is that a host doing host-side auto-approval treats such an ask as
   * meant for a human.
   *
   * `toolUseId` is `''` when the CLI gave none: uncorrelatable, never to be matched against another
   * request's empty id. */
  | {
      type: 'permission_requested';
      permissionId: string;
      toolUseId: string;
      toolName: string;
      input: unknown;
      origin: PermissionOrigin;
      /** SDK `decisionReason`. */
      providerReason?: string;
      /** SDK `description`. */
      providerDescription?: string;
      /** SDK `blockedPath`. */
      providerBlockedPath?: string;
      /** SDK `matchedAskRule`. */
      providerMatchedAskRule?: ProviderMatchedAskRule;
    }
  | { type: 'permission_resolved'; permissionId: string; outcome: PermissionOutcome }
  | ({
      type: 'turn_completed';
      turnId: string;
      outcome: TurnOutcome;
      resultText: string;
      isError: boolean;
      stopReason: string | null;
      /** The closing result's `origin.kind`, verbatim, when it had one. */
      originKind?: string;
      /** The closing result's `num_turns`, when it reported one. */
      numTurns?: number;
    } & TurnResultDetail)
  | { type: 'session_closed'; reason: SessionCloseReason }
  /** The CLI said, in a `system/status` frame, that its permission mode moved by itself. Verbatim, in
   * `session_ready.permissionMode`'s vocabulary, and only when it differs from the last report. */
  | { type: 'cli_mode_reported'; permissionMode: string }
  /** A `setPermissionMode` the CLI acknowledged. `permissions` is the host-level mode now on the
   * gate, `permissionMode` the provider-level one the CLI accepted (SessionReady's vocabulary), and
   * `bypassDefaultDenyApplied` whether entering bypass applied the conservative floor. */
  | { type: 'permission_mode_changed'; permissions: ClaudeHostPolicy['permissions']; permissionMode: string; bypassDefaultDenyApplied: boolean }
  /** Whether a session created with `resume` actually attached to the id it asked for. Emitted at
   * most once, and only for a session that asked to resume.
   *
   * Exists because the two outcomes are observable at very different times and the caller cannot
   * tell them apart from silence. A REJECTED resume announces itself within ~2s and with no turn
   * sent -- the CLI emits a result carrying `No conversation found with session ID: <id>` and the
   * SDK generator then throws. An ATTACHED one is not observable until the first turn, because the
   * provider reports its session id in a `system`/`init` message that arrives at the start of a
   * TURN (measured: a valid resume with no turn sent produced zero events over 24 seconds). Before
   * this event existed, every one of those signals was discarded -- `pump()`'s catch bound nothing
   * at all -- and a failed resume was shape-identical to any other provider crash. */
  | {
      type: 'resume_outcome';
      requestedProviderSessionId: string;
      status: 'attached' | 'rejected' | 'initialization_failed';
      /** Set only when status === 'attached'. Compare it to the requested id -- unless `forked`. */
      attachedProviderSessionId?: string;
      /** True when this session asked to fork, in which case the provider legitimately returns a
       * DIFFERENT id and an equality check on the two ids above is the wrong test. */
      forked: boolean;
      detail?: string;
    }
  /** The CLI refused a tool call on its own, before asking anyone (SDK `system/permission_denied`):
   * its auto-mode classifier, a settings deny rule, or its mode. Strings verbatim from the SDK
   * message; `reasonType`/`reason` are absent when it gave none, and `toolUseId`/`toolName` are `''`.
   * Only a session whose policy states `cliPermissionMode` produces it (`permissionDeniedEventsFor`);
   * any other session gets the `provider_notice` it always got for this message. Informational: the
   * CLI has already refused the call, and the model already has the refusal as the tool result. */
  | { type: 'permission_denied'; toolUseId: string; toolName: string; reasonType?: string; reason?: string }
  /** A message sent with `steerTurn` reached the model. `intoRunningTurn` true: the CLI folded it into
   * the turn it was steered into, after a tool batch, and that turn goes on with it. False: it runs as
   * a turn of its own after the steered turn ended (no tool boundary came, or the turn was
   * interrupted); `turnId` is then that new turn, which the session opened with a `turn_started`.
   * Exactly one of this and `user_message_dropped` per steered message. */
  | { type: 'user_message_delivered'; clientMessageId: string; turnId: string; intoRunningTurn: boolean }
  /** A message sent with `steerTurn` will never reach the model: the CLI cancelled, discarded or
   * refused it (its `command_lifecycle` states of those names), or the session ended first. */
  | { type: 'user_message_dropped'; clientMessageId: string; reason: SteerDropReason }
  /** The session's whole slash-command list, to replace any list the consumer holds. `initialize`:
   * the CLI's answer to the SDK's initialize request, sent once shortly after the session starts and
   * before any turn. `changed`: the CLI's `system/commands_changed` push (skills found as the agent
   * works). An `initialize` answer that arrives after a `changed` push is not sent: it is older. */
  | { type: 'commands_updated'; commands: SlashCommandInfo[]; source: 'initialize' | 'changed' }
  /** Design doc §9.3/§10.2: any real SDK message this package does not specifically translate
   * lands here -- diagnostic only, never thrown, never silently dropped. `kind`/`subtype` mirror
   * the raw message's own `type`/`subtype` fields (when present) so a human can correlate this
   * against `sdk.d.ts` without this package needing to re-export the raw payload verbatim. */
  | { type: 'provider_notice'; kind: string; subtype: string | null; raw: unknown }
  /** A more specific cause for a turn already announced, read from a frame that came later. */
  | { type: 'turn_cause_updated'; turnId: string; cause: TurnCause }
  /** The CLI ran a cycle of its own, for `cause`, inside the open turn `turnId`. */
  | { type: 'cli_cycle_started'; turnId: string; cause: TurnCause }
  /** The whole background-task roster; replaces any roster held for the session. */
  | { type: 'background_tasks_changed'; tasks: BackgroundTask[] }
  /** One CLI frame about one background task. */
  | ({ type: 'task_event' } & TaskEventPayload)
  /** A notice the CLI's own terminal shows. */
  | ({ type: 'session_notice' } & SessionNoticePayload)
  /** The conversation was cleared; the session goes on under a new provider conversation id. */
  | { type: 'conversation_reset'; newConversationId: string; trigger?: string }
  /** The model asked the user a question (`kind` `question`, with `questions`) or proposed a plan for
   * review (`kind` `plan_approval`, with `plan`). Neither payload is present when the interaction could
   * not be offered (`unsupportedReason` then says why). This kernel always sets `kind`; an event without
   * one is a question. */
  | {
      type: 'interaction_requested';
      interactionId: string;
      toolUseId: string;
      kind?: InteractionKind;
      questions?: InteractionQuestion[];
      plan?: PlanProposal;
      unsupportedReason?: string;
    }
  /** How an interaction ended; exactly one per `interaction_requested`, of the same `kind` (always set
   * by this kernel; absent reads as a question). `modeAfter` is set on an `approved` plan, the execution
   * mode the person approved into; `feedback` on `kept_planning`, what the person asked to change. */
  | {
      type: 'interaction_resolved';
      interactionId: string;
      kind?: InteractionKind;
      outcome: InteractionOutcome;
      answers?: ShownAnswer[];
      modeAfter?: PlanExecutionMode;
      feedback?: string;
      reason?: string;
    }
  /** The model called a tool the host declared. `toolUseId` is empty when the CLI gave none;
   * `argumentsJson` is the call's arguments as JSON text, always an object and never checked against the
   * declared schema. */
  | { type: 'client_tool_call'; callId: string; toolUseId: string; tool: string; argumentsJson: string }
  /** How a client tool call ended; exactly one per `client_tool_call` while the session's stream lives. */
  | { type: 'client_tool_call_settled'; callId: string; outcome: ClientToolCallOutcome };

/**
 * `answered`, `interrupted` and `session_closed` are facts. `timed_out`, `withdrawn` and
 * `provider_failed` are best-effort labels no host may branch on: every outcome means the call is over.
 */
export type ClientToolCallOutcome = 'answered' | 'interrupted' | 'session_closed' | 'timed_out' | 'withdrawn' | 'provider_failed';
/** A `client_tool_call` event on its own, as the client tool port lists the open ones. */
export type ClientToolCallEvent = Extract<ClaudeRuntimeEvent, { type: 'client_tool_call' }>;
/** A `client_tool_call_settled` event on its own. */
export type ClientToolCallSettledEvent = Extract<ClaudeRuntimeEvent, { type: 'client_tool_call_settled' }>;

/** An `interaction_requested` event on its own, as the interaction port lists the pending ones. */
export type InteractionRequestedEvent = Extract<ClaudeRuntimeEvent, { type: 'interaction_requested' }>;
/** An `interaction_resolved` event on its own. */
export type InteractionResolvedEvent = Extract<ClaudeRuntimeEvent, { type: 'interaction_resolved' }>;

/** Who started a turn. */
export type TurnOrigin = 'client' | 'follow_up' | 'cli';

export type TurnCauseKind = 'task' | 'scheduled' | 'peer' | 'other' | 'unknown';

/** Why the CLI started a turn: facts read from its frames. Which fields are set depends on `kind`. */
export type TurnCause = {
  kind: TurnCauseKind;
  taskId?: string;
  taskKind?: TaskKind;
  taskStatus?: TaskStatus;
  description?: string;
  summary?: string;
  peerName?: string;
  /** A peer's message body. */
  text?: string;
  wakeupSource?: string;
  /** When a scheduled prompt was due, milliseconds since the Unix epoch. */
  scheduledForMs?: number;
  scheduleReason?: string;
  cronId?: string;
  /** The scheduled prompt itself. */
  prompt?: string;
};

export type TaskKind = 'shell' | 'monitor' | 'local_agent' | 'workflow' | 'other';

export type TaskStatus = 'pending' | 'running' | 'paused' | 'completed' | 'failed' | 'stopped' | 'killed';

export type TaskEdge = 'started' | 'progress' | 'updated' | 'notified';

/** One background task as the CLI's roster lists it. */
export type BackgroundTask = {
  taskId: string;
  runId?: string;
  kind: TaskKind;
  /** The CLI's own type word, verbatim. */
  taskType: string;
  description: string;
  subagentType?: string;
  parentTaskId?: string;
  toolUseId?: string;
  ambient: boolean;
  workflowName?: string;
};

/** Token and time spent by a background task so far. */
export type TaskUsage = { totalTokens: number; toolUses: number; durationMs: number };

export type WorkflowPhase = { index: number; title: string; kind: string };

export type WorkflowAgent = {
  index: number;
  label: string;
  phaseIndex: number;
  state: string;
  model?: string;
  agentType?: string;
  tokens?: number;
  toolCalls?: number;
  durationMs?: number;
  error?: string;
};

export type WorkflowProgress = { phases: WorkflowPhase[]; agents: WorkflowAgent[] };

/** A `task_event` without its `type` tag. */
export type TaskEventPayload = {
  edge: TaskEdge;
  taskId: string;
  runId?: string;
  task?: BackgroundTask;
  status?: TaskStatus;
  summary?: string;
  lastToolName?: string;
  usage?: TaskUsage;
  /** When the task ended, milliseconds since the Unix epoch. */
  endTimeMs?: number;
  error?: string;
  isBackgrounded?: boolean;
  reason?: string;
  outputFile?: string;
  /** On progress edges of workflow tasks only. */
  workflowProgress?: WorkflowProgress;
};

export type SessionNoticeKind =
  | 'api_retry'
  | 'rate_limit'
  | 'model_fallback'
  | 'model_refusal'
  | 'compacting'
  | 'compact_boundary'
  | 'informational'
  | 'notification'
  | 'peer_hold';

export type ApiRequestStage = 'requesting' | 'responding' | 'thinking';

export type NoticeLevel = 'info' | 'notice' | 'suggestion' | 'warning';

export type RateLimitStatus = 'allowed' | 'allowed_warning' | 'rejected';

export type PeerHoldState = 'held' | 'released' | 'dropped';

/** A `session_notice` without its `type` tag. `content` is only ever the CLI's own text. */
export type SessionNoticePayload = {
  kind: SessionNoticeKind;
  level: NoticeLevel;
  content?: string;
  attempt?: number;
  maxRetries?: number;
  retryDelayMs?: number;
  errorStatus?: number;
  fromModel?: string;
  toModel?: string;
  preTokens?: number;
  postTokens?: number;
  rateStatus?: RateLimitStatus;
  /** When the rate limit resets, milliseconds since the Unix epoch. */
  resetsAtMs?: number;
  utilization?: number;
  trigger?: string;
  peerName?: string;
  holdState?: PeerHoldState;
  /** The CLI's word for why an API call is being retried. */
  errorKind?: string;
  /** A model refusal's fallback scope, `session` or `local`; absent means `session`. */
  fallbackScope?: string;
  /** `api_retry` only: the failed attempt got no response headers within the CLI's first-byte window and
   * waited this long, in milliseconds. */
  noResponseWaitedMs?: number;
  /** With `noResponseWaitedMs`: how long the retry waits for headers, in milliseconds. */
  noResponseRetryWaitMs?: number;
  /** `rate_limit` only: the length of the usage window the report is about, in minutes (five hours 300,
   * seven days 10080); absent when the CLI named no window or one without a fixed length (overage). */
  limitWindowMinutes?: number;
};

export type InteractionQuestionOption = { label: string; description: string; preview?: string };

/** One question of a structured question set, as the model asked it. */
export type InteractionQuestion = { question: string; header: string; multiSelect: boolean; options: InteractionQuestionOption[] };

/** What an interaction asks of the person: an answer to the model's questions, or a decision on its plan. */
export type InteractionKind = 'question' | 'plan_approval';

/** The execution mode a person approves a plan into, in the host's terms. The CLI itself only ever
 * leaves plan mode for the mode the session was created in; this names the host's own policy after. */
export type PlanExecutionMode = 'manual' | 'auto' | 'bypass';

/** A plan the model proposed with `ExitPlanMode`: the text verbatim, the SHA-256 (lowercase hex) of its
 * UTF-8 bytes that an approval must name, and the prompts the model listed as needing permission, which
 * are shown as information and never become a permission. */
export type PlanProposal = { plan: string; planSha256: string; allowedPrompts: PlanAllowedPrompt[] };

/** One entry of a plan's `allowedPrompts`, as the model wrote it. */
export type PlanAllowedPrompt = { tool: string; prompt: string };

export type InteractionOutcome =
  | 'answered'
  | 'declined'
  | 'chat_requested'
  | 'approved'
  | 'kept_planning'
  | 'interrupted'
  | 'expired'
  | 'session_closed'
  | 'provider_failed'
  | 'host_refused';

/** What was sent to the model for one answered question. */
export type ShownAnswer = { questionIndex: number; answer: string; notes?: string };

/** A background task's output, or the part of it that was asked for. */
export type TaskOutputResult = {
  output: Uint8Array;
  /** The whole output's size in bytes. */
  totalBytes: number;
  /** `output` is only part of it. */
  truncated: boolean;
  /** Where `output` starts in the whole output. */
  offset: number;
};

/** What the CLI says it will use. Each is `''` when it did not say. */
export type AppliedSettings = { model: string; effort: string };

/** One model the CLI offers, in its own words. */
export type ModelOption = {
  value: string;
  resolvedModel: string;
  displayName: string;
  description: string;
  supportsEffort: boolean;
  supportedEffortLevels: string[];
  supportsAutoMode: boolean;
};

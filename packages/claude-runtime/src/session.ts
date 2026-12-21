import { ScheduleLedger } from './scheduleLedger.js';
import { query as realQuery } from '@anthropic-ai/claude-agent-sdk';
import type { McpSdkServerConfigWithInstance, Options, SDKMessage, SDKUserMessage } from '@anthropic-ai/claude-agent-sdk';
import { randomUUID } from 'node:crypto';
import { hasParent, translateMessage, turnFrameOf, type TranslationContext } from './eventTranslation.js';
import { TurnTracker, type ResultFacts, type TrackerStep } from './turnTracker.js';
import { ApiRequestProgressReader } from './apiRequestProgress.js';
import { ContextUsageReader } from './contextUsage.js';
import { BackgroundTasks } from './backgroundTasks.js';
import type { AccountIdentity, AppliedSettings, ClaudeHostPolicy, ClaudeRuntimeEvent, ClaudeSessionConfig, ClientInteractions, EffectiveSessionOptions, EffectiveToolOptions, PermissionOutcome, SendTurnOptions as TextSendTurnOptions, SessionCloseReason, SlashCommandInfo, SteerDropReason, SteerTurnOptions, TaskOutputResult, TurnOutcome, ModelOption } from './types.js';
import type { EffortLevel, ModelInfo, PermissionMode as SdkPermissionMode } from '@anthropic-ai/claude-agent-sdk';
import { applyAccountEnv, type ClaudeAccount } from './account.js';
import type { MinimalQuery } from './queryTypes.js';
import { PermissionBroker, type GateDecision, type PermissionAnswer } from './permissionBroker.js';
import { resultDetail } from './resultDetail.js';
import { DEFAULT_ACCOUNT_INFO_TIMEOUT_MS, probeAccountIdentity, type AccountProbe } from './accountIdentity.js';
import { createClientToolPort, type ClientToolPort } from './clientToolBroker.js';
import { clientToolsProblem } from './clientTools.js';
import { expectedInitMcpServers, initCheckProblem, initToolViolation, permittedInitTools, requiredInitTools, verifiesInitTools } from './toolInvariant.js';
import { CONNECTOR_SWITCH_ENV, copyExtraMcpServers, type ExtraMcpServers } from './extraMcpServers.js';
import { webFetchDenyFor } from './webFetchDeny.js';
import { createInteractionPort, type InteractionFailCause, type InteractionPort } from './interactionPort.js';
import { applyQuestionOptIn, gateAbstains } from './questionOptions.js';
import { applyPlanOptIn, ENTER_PLAN_TOOL, planAllowAnswer, planGateAbstains, planOffered } from './planOptions.js';
import { readOutput, TaskNotFoundError, TaskOutputUnavailableError, type OutputRange } from './taskOutput.js';
import { userContent, type TurnImage } from './turnContent.js';

export type SendTurnOptions = TextSendTurnOptions & { content?: TurnImage[] };

/**
 * The real SDK's `query()` signature (sdk.d.ts:2839): `(params: { prompt: string |
 * AsyncIterable<SDKUserMessage>; options?: Options }) => Query`. Narrowed to `MinimalQuery`'s
 * return type (Task 1) so this module and its tests can both satisfy the same function type --
 * the real SDK's `Query` is a strict superset of `MinimalQuery`.
 */
export type QueryFn = (params: { prompt: string | AsyncIterable<SDKUserMessage>; options?: Options }) => MinimalQuery;

/**
 * What `executable: 'host_cli'` spawns when the caller names nothing more specific. A bare command
 * name, resolved through PATH by the spawn itself -- deliberately the same string the sidecar's own
 * version probe defaults to, so the binary that gets measured and the binary that gets run are
 * never two different things.
 */
export const DEFAULT_HOST_CLI_PATH = 'claude';

/**
 * Applied to a BYPASS session that states no tool restriction at all. Same names and same order as
 * Neovibe's own legacy list (`neovibe/agent/src/process.rs`'s `CONSERVATIVE_DISALLOWED_TOOLS`) so
 * the two paths agree and a reader can grep across both repos.
 *
 * A floor, not a lock: any stated restriction takes it off (see `usesDefaultBypassDeny`), and even
 * when it applies it is a configuration boundary -- see `ClaudeHostPolicy.toolPolicy`'s own comment.
 */
export const CONSERVATIVE_BYPASS_DENY: readonly string[] = Object.freeze([
  'Bash',
  'Write',
  'Edit',
  'NotebookEdit',
]);
// Frozen, not merely `readonly`. `readonly` is erased at compile time, and this array is exported
// from the package index for other code to read, so an unfrozen one is a shared mutable security
// constant. Emptying it in process produces precisely the apply/announce divergence
// `usesDefaultBypassDeny` exists to make impossible: `policyToBaseOptions` guards on
// `deny.length > 0`, so `disallowedTools` would be left unset while the notice still fired claiming
// `bypass_default_deny_applied` -- a bypass session with no hook, no deny list, and an event
// asserting it was protected.

/**
 * The single source of truth for "this policy states no tool restriction whatsoever, under a
 * permission mode that installs no gate either". Used by `policyToBaseOptions` to decide whether to
 * inject `CONSERVATIVE_BYPASS_DENY`, and by `createSession` to decide whether to announce that it
 * did -- two call sites, one rule, so they cannot disagree about which sessions got the default.
 *
 * `bypass` is the only mode this can be true for on purpose: it is the one mode where no PreToolUse
 * hook is installed at all, so "no tool policy" would otherwise mean "nothing is watching, and
 * nothing said so". Present-but-empty counts as silence deliberately -- `{}` and `{ deny: [] }` are
 * the shapes a caller reaches by forgetting, not by choosing.
 *
 * `unrestricted` is the one shape a caller reaches by CHOOSING it, and it is therefore the one that
 * is not silence. It was added because the carve-out above had only one exit: state some other
 * restriction. A caller that genuinely wanted every tool had to claim it wanted something narrower
 * -- and `deny: ['bash']`, lowercase, is a typo the sidecar cannot tell from a statement, as
 * `ClaudeHostPolicy.tool_policy`'s own comment admits. Now the deliberate case has its own spelling
 * and the typo no longer imitates it.
 *
 * Tested for `true`, never for presence. It arrives from a proto3 scalar, which is `false` for every
 * sender that never heard of the field, so a presence check would read all of them as having
 * declined the floor.
 */
export function usesDefaultBypassDeny(policy: ClaudeHostPolicy): boolean {
  return policy.permissions === 'bypass'
    && policy.toolPolicy?.unrestricted !== true
    && (policy.toolPolicy?.deny ?? []).length === 0
    && policy.toolPolicy?.allow === undefined;
}

/**
 * The tools the CLI adds to the model's context once the SDK passes it `--permission-prompt-tool
 * stdio`, which the SDK does whenever `canUseTool` is set. Measured in neovibe's O3 spike (CLI
 * 2.1.283, SDK 0.3.252): the same gated session reported 24 tools at system/init without the
 * callback (t1) and 27 with it (t2), the extra three being exactly these.
 *
 * Disallowed on every session that gets the callback, so opting into provider prompts changes who
 * answers the CLI's own asks and nothing about what the model can call. AskUserQuestion is an
 * interactive dialog: it stays denied unless the session also opts into structured questions
 * (`clientInteractions.questions`, applied by `applyQuestionOptIn`), which takes it off the applied
 * list and routes its call to the host's question card. EnterPlanMode and ExitPlanMode stay denied
 * unless the session opts into plan mode (`clientInteractions.planMode`, applied by `applyPlanOptIn`),
 * which offers both and routes ExitPlanMode's plan to the host's plan review. A caller's own
 * `toolPolicy.deny` of any of them still wins.
 *
 * Frozen for the reason CONSERVATIVE_BYPASS_DENY is: exported, so an unfrozen one is shared mutable
 * state that decides what a session's model can see.
 */
export const PROVIDER_PROMPT_TOOL_DENY: readonly string[] = Object.freeze([
  'AskUserQuestion',
  'EnterPlanMode',
  'ExitPlanMode',
]);

/**
 * The one rule for whether a session routes the CLI's own permission prompts to the host: an
 * `interactive` session whose policy states `providerPermissionPrompts: true`. Two call sites,
 * `policyToBaseOptions` (the three tools above) and `createSession` (`canUseTool`), so the tools can
 * never be removed from a session that does not get the callback, or the callback installed on one
 * whose model can still reach them.
 *
 * `interactive` only: `bypass` installs no gate and its CLI does not ask, and `verdandi_rules` is left
 * exactly as it was (a ruling of the change that added this; the kernel otherwise treats the two gated
 * modes alike). Decided from the policy the session is CREATED with -- options reach the CLI once --
 * so a later `setPermissionMode` neither installs nor removes the callback.
 *
 * Tested for `true`, never for presence: it arrives from a proto3 scalar.
 */
export function usesProviderPermissionPrompts(policy: ClaudeHostPolicy): boolean {
  return policy.permissions === 'interactive' && policy.providerPermissionPrompts === true;
}

/**
 * Why a policy's `cliPermissionMode` cannot be honoured as written, or `null` when it can. One rule for
 * two callers: the sidecar refuses such a request as a client error before any session exists, and
 * `createSession` refuses it for every other kernel caller.
 *
 * `'auto'` needs `interactive`. Under `bypass` there is no gate and the CLI runs `bypassPermissions`, so
 * an auto classifier would decide nothing; under `verdandi_rules` the gate's answers come from rules
 * rather than a host that could defer. And it cannot be `permissionModeSwitchable`: this kernel's
 * `setPermissionMode` refuses every switch on a session created in `auto` (see there; the CLI itself
 * accepts `plan` and `auto` there, and plan mode goes through `setPlanning`), so the flag would only
 * launch the CLI with `--allow-dangerously-skip-permissions` for a switch that can never happen.
 */
export function cliPermissionModeProblem(policy: ClaudeHostPolicy): string | null {
  if (policy.cliPermissionMode !== 'auto') {
    return null;
  }
  if (policy.permissions !== 'interactive') {
    return `cli_permission_mode auto needs permissions interactive, not ${policy.permissions}: the CLI's auto classifier only decides calls the host's gate leaves to it, which only an interactive session's host can do`;
  }
  if (policy.permissionModeSwitchable === true) {
    return 'cli_permission_mode auto cannot be combined with permission_mode_switchable: a session created in auto refuses every permission-mode switch';
  }
  return null;
}

/**
 * Whether a session turns the SDK's `system/permission_denied` into a `permission_denied` event: only
 * when its policy STATES `cliPermissionMode`. Every other session gets the `provider_notice` it always
 * got for that message -- the CLI emits it in `default` mode too (a settings tier's deny rule, for
 * one), so gating it on `auto` alone would not keep it from a caller that never asked for it.
 */
export function permissionDeniedEventsFor(policy: ClaudeHostPolicy): boolean {
  return policy.cliPermissionMode !== undefined;
}

/** Makes the CLI report its session state (`system/session_state_changed`); see `policyToBaseOptions`. */
export const SESSION_STATE_EVENTS_ENV = 'CLAUDE_CODE_EMIT_SESSION_STATE_EVENTS';

/**
 * Maps `ClaudeHostPolicy` (design doc §5.3) to the real SDK's `Options` fields this task's scope
 * covers. `permissions`/hook installation is Task 4's job -- this function must NOT set
 * `options.hooks` or `options.canUseTool`, so a caller who bypasses Task 4's `createSessionWithHook`
 * (Task 4 wraps this) never accidentally gets an unprotected session that looks configured. (It does
 * remove `PROVIDER_PROMPT_TOOL_DENY` for a policy with `providerPermissionPrompts`; `createSession`
 * installs the matching `canUseTool`.)
 *
 * ### What `configuration: 'isolated'` has to set, and why `settingSources` alone was not it
 *
 * `settingSources: []` disables exactly four things, per the SDK's own doc for that option:
 * `~/.claude/settings.json`, `.claude/settings.json`, `.claude/settings.local.json`, and CLAUDE.md.
 * Three channels into the host environment run past it entirely, so an `isolated` session that
 * only emptied `settingSources` was isolated in name and not in effect:
 *
 * - **`$CLAUDE_CONFIG_DIR/.claude.json`** -- a different file from any settings.json, holding
 *   per-project state and per-project `mcpServers`. Not a setting source; the only lever on it is
 *   which directory `CLAUDE_CONFIG_DIR` names, which is `account`'s business below.
 * - **Auto-memory** -- reads and writes `~/.claude/projects/<sanitized-cwd>/memory/` by default
 *   (SDK `Settings.autoMemoryDirectory` doc). Closed here from both sides: the `Settings` flag
 *   layer via `options.settings`, and `CLAUDE_CODE_DISABLE_AUTO_MEMORY` for the code paths that
 *   read the env var directly.
 * - **MCP** -- `strictMcpConfig`'s own doc enumerates what it, and only it, suppresses: project
 *   `.mcp.json`, user settings, plugins, and on-disk agent frontmatter. Beyond those sit the
 *   claude.ai connectors, which are reachable through whichever account is authenticated and
 *   therefore not a filesystem question at all. `mcpServers: {}` is set alongside it so the
 *   allowed set is stated rather than defaulted.
 *
 * `account` is orthogonal to all of that and applies to both profiles: it pins *which* account the
 * subprocess authenticates as. Left undefined (the shipped default) no `env` override is produced,
 * and the SDK's own `env: {...process.env}` default stands.
 *
 * ### `executable`
 *
 * `sdk_bundled` leaves `pathToClaudeCodeExecutable` unset, which is how the SDK is told to use the
 * native CLI binary shipped inside its own npm package -- a version pinned to the SDK dependency
 * and changed only by bumping it. `host_cli` points it at the CLI installed on the machine, which
 * updates on its own schedule: the same binary a human runs, with the same features and fixes, and
 * the same drift. These are genuinely different programs at different versions on the same host, so
 * this field was never cosmetic -- it went unread, which meant every session silently got
 * `sdk_bundled` no matter what the policy said, including the default policy, which says `host_cli`.
 */
export function policyToBaseOptions(
  policy: ClaudeHostPolicy,
  cwd: string,
  overrides: { account?: ClaudeAccount; baseEnv?: NodeJS.ProcessEnv; hostCliPath?: string; extraMcpServers?: ExtraMcpServers; clientToolServer?: McpSdkServerConfigWithInstance; clientInteractions?: ClientInteractions } = {},
): Options {
  const options: Options = {
    cwd,
    persistSession: policy.persistence === 'host_cli',
    // `??` because the question is PRESENCE, not truthiness: an explicit `[]` is a real request
    // ("load no filesystem settings tiers") and must reach the SDK as `[]`.
    //
    // Note for anyone "simplifying" this: `||` would NOT break it -- `[]` is truthy in JavaScript,
    // so `||` and `??` agree on every inhabitant of this field's type. The mutation that actually
    // collapses presence is a LENGTH check -- `policy.settingSources?.length ? … : preset` -- which
    // silently turns "load nothing, stated" into "defer to the preset", i.e. full inheritance of the
    // operator's `~/.claude` for a caller who asked for the opposite. That is the mutation the test
    // guards, and it is the one to reach for when proving the guard still bites.
    //
    // `policy.settingSources` overrides the settings-tier half of `configuration` and nothing else
    // -- the `isolated` block further down is untouched by it, which is what keeps `isolated` +
    // `['project','local']` meaning "project CLAUDE.md, but MCP and auto-memory still closed"
    // rather than quietly re-opening them.
    settingSources: policy.settingSources ?? (policy.configuration === 'native' ? ['user', 'project', 'local'] : []),
    // When on, the SDK additionally emits `stream_event` messages carrying Anthropic Messages API
    // streaming events while a reply is being produced. Absent it, a consumer sees nothing at all
    // until a whole assistant message lands -- measured at ~12s of silence for a 1500-word reply.
    includePartialMessages: policy.streaming === 'partial',
  };
  // ALWAYS stated, gated modes included -- never left for something else to fill in. The CLI picks
  // its starting mode from an ordered candidate list, first entry wins: `--permission-mode`, then
  // `permissions.defaultMode` from the loaded settings tiers, project and local among them (CLI
  // 2.1.283, the resolver that also prints "only policy/user/flag settings may grant bypass mode").
  // Both of those tiers are files in the repository being worked on, and neovibe loads both. With
  // no flag, a cloned repo's `.claude/settings.json` DOES start a gated session in `acceptEdits`
  // (measured, tests/realSdk.defaultMode.integration.test.ts; 2.1.283 ignores `bypassPermissions`
  // and `auto` from those tiers, a property of that build and not of anything here). Whatever the
  // PreToolUse hook leaves undecided is then the repo's call, not the host's. The same test found
  // the worst case feared for this -- a hook timeout falling through to `acceptEdits` -- does NOT
  // happen on 2.1.283 (a timed-out hook's call is refused in any mode), so this is defence in depth
  // against the next CLI or SDK, not a live hole on that pair.
  //
  // Leaving it unset was only safe by accident: SDK 0.3.252 substitutes `'default'` itself for an
  // unset `permissionMode` (claude-agent-sdk/sdk.mjs:162, `permissionMode ??
  // (resolvePermissionModeInCli ? undefined : 'default')`), behind an undocumented option that turns
  // the substitution off. That is the SDK's default, not this package's decision, so it is made here.
  // Resume goes through this function too. Same mapping `setPermissionMode` uses, so creation and
  // switching cannot name different modes.
  options.permissionMode = providerPermissionMode(policy.permissions, policy.cliPermissionMode);
  if (policy.permissions !== 'bypass' && policy.permissionModeSwitchable === true) {
    // What makes a GATED session switchable to bypass later (`setPermissionMode`), and only when the
    // caller opted in: as root/sudo without IS_SANDBOX=1 the CLI exits 1 at startup with this flag
    // ("--dangerously-skip-permissions cannot be used with root/sudo privileges"). The CLI refuses
    // `set_permission_mode: bypassPermissions` on a session that was not launched with it -- read
    // out of the 2.1.283 binary: "Cannot set permission mode to bypassPermissions because the
    // session was not launched with --dangerously-skip-permissions" (code `bypass_not_launched`) --
    // and `--allow-dangerously-skip-permissions` is the flag that makes bypass AVAILABLE without
    // starting in it. It changes no mode: the session still starts in `default` and still reports
    // it at system/init, and only this host can switch it (the SDK channel is the only way in; no
    // tool the model can call sets a permission mode).
    options.allowDangerouslySkipPermissions = true;
  }
  if (policy.executable === 'host_cli') {
    options.pathToClaudeCodeExecutable = overrides.hostCliPath ?? DEFAULT_HOST_CLI_PATH;
  }

  // Applied HERE rather than at the sidecar boundary, for the same reason this function's own doc
  // comment gives about hooks: a kernel consumer that does not go through the sidecar must not be
  // able to skip it.
  const deny = [...(policy.toolPolicy?.deny ?? [])];
  if (usesDefaultBypassDeny(policy)) {
    deny.push(...CONSERVATIVE_BYPASS_DENY);
  }
  // Scoped rules, not tool names: WebFetch stays available and only the matching fetches are
  // refused. Applied here for the same reason as the floor above -- a kernel consumer that does not
  // go through the sidecar (the M1 probe) must get exactly what a production session gets.
  deny.push(...webFetchDenyFor(policy));
  // Here rather than beside `canUseTool` in `createSession`, for the reason above: a kernel consumer
  // that builds its own Options from this function gets the same tool set a production session does.
  // Appended after everything the caller stated, and only names not already there.
  if (usesProviderPermissionPrompts(policy)) {
    for (const tool of PROVIDER_PROMPT_TOOL_DENY) {
      if (!deny.includes(tool)) {
        deny.push(tool);
      }
    }
  }
  if (deny.length > 0) {
    options.disallowedTools = deny;
  }
  if (policy.toolPolicy?.allow !== undefined) {
    // `Options.tools`, NEVER `Options.allowedTools`. The SDK's own doc for allowedTools: "List of
    // tool names that are auto-allowed without prompting for permission. These tools will execute
    // automatically without asking the user for approval. To restrict which tools are available,
    // use the `tools` option instead." Putting an allow list there would WIDEN access -- every
    // named tool would stop prompting -- under a field whose name promises the opposite.
    //
    // `[]` reaches here intact on purpose: `Options.tools` documents "`[]` (empty array) - Disable
    // all built-in tools", so present-but-empty is a stated request and not the same as absent.
    options.tools = [...policy.toolPolicy.allow];
  }

  const envOverlay: Record<string, string> = {};
  if (policy.configuration === 'isolated') {
    options.strictMcpConfig = true;
    options.mcpServers = {};
    options.settings = { autoMemoryEnabled: false };
    envOverlay.CLAUDE_CODE_DISABLE_AUTO_MEMORY = '1';
  }
  // The servers the process that started this sidecar declared (VERDANDI_CLAUDE_EXTRA_MCP_SERVERS,
  // extraMcpServers.ts) and the session's own client tools, for NATIVE and ISOLATED alike: they are
  // stated, not discovered, so an ISOLATED session keeps `strictMcpConfig` and now sees exactly these.
  // Absent, nothing below runs and the options are byte-identical to a build without them.
  //
  // An ISOLATED session that has either also turns the claude.ai connectors off, twice, through this
  // session's own settings and environment (never the process's, which a NATIVE session shares).
  // `strictMcpConfig` already keeps them out on CLI 2.1.288; these two are for a CLI that stops
  // doing so, since a connector would then sit beside the declared servers. Measured: each one alone
  // removes a connector a non-strict session loads, and `ENABLE_CLAUDEAI_MCP_SERVERS` disables on
  // 0/false/no/off (docs/measurements/2026-10-08-c0-extra-mcp-servers.md §2). A NATIVE session
  // keeps the user's connectors: they are part of the configuration it loads on purpose.
  if (overrides.extraMcpServers !== undefined || overrides.clientToolServer !== undefined) {
    options.mcpServers = {
      ...(options.mcpServers ?? {}),
      ...(overrides.extraMcpServers === undefined ? {} : copyExtraMcpServers(overrides.extraMcpServers)),
      // After the copy and never through it: the entry holds a live server, which a structured clone
      // cannot carry.
      ...(overrides.clientToolServer === undefined ? {} : { [overrides.clientToolServer.name]: overrides.clientToolServer }),
    };
    if (policy.configuration === 'isolated') {
      options.settings = { autoMemoryEnabled: false, disableClaudeAiConnectors: true };
      envOverlay[CONNECTOR_SWITCH_ENV] = 'false';
    }
  }

  // Every session: the CLI reports `session_state_changed` (idle, running, requires_action) only when
  // this is set, and the turn rules read `idle` to end a turn that never got a result (see
  // `TurnTracker.sessionState`). The kernel consumes those frames and forwards none of them. A value
  // the host environment already has is overwritten, so the session's turn rules do not depend on it.
  envOverlay[SESSION_STATE_EVENTS_ENV] = '1';

  // Overlay, never replacement: the subprocess still needs PATH, HOME, proxy variables and the rest
  // of the host environment to function. Bash timeout values belong to the host too: neither
  // BASH_MAX_TIMEOUT_MS nor BASH_DEFAULT_TIMEOUT_MS is decided here. Only the keys above are.
  // Since the overlay is never empty, `env` is always set: the SDK's own default is the same copy of `process.env`
  // (`env: {...process.env}`), so the CLI's environment differs from the default only by the overlay.
  //
  // A pinned account is bound on top: an account at the CLI's default location is bound by the tuple
  // being ABSENT (see `applyAccountEnv`), so an inherited CLAUDE_CONFIG_DIR cannot decide.
  const env = { ...(overrides.baseEnv ?? process.env), ...envOverlay };
  options.env = overrides.account !== undefined ? applyAccountEnv(env, overrides.account) : env;
  // The host stops background tasks one at a time, so an interrupt may leave agents and workflows
  // running, as the CLI's own terminal does. Without it the CLI kills them on an interrupt, since this
  // host would otherwise have no way to stop one it spared. Only true is stated; false or absent
  // leaves the option unset, and the options exactly as before the field existed.
  if (policy.perTaskStop === true) {
    options.perTaskStopAffordance = true;
  }
  // Last, so whatever it adds sees the environment and the account binding as they are built above.
  applyQuestionOptIn(options, { policy, clientInteractions: overrides.clientInteractions, baseEnv: overrides.baseEnv });
  applyPlanOptIn(options, { policy, clientInteractions: overrides.clientInteractions });
  return options;
}

type PendingInput = { message: SDKUserMessage } | { end: true };

/**
 * Builds the async-iterable prompt input the real SDK's streaming-input mode needs (`query()`'s
 * `prompt: AsyncIterable<SDKUserMessage>` overload) together with a `push` function the session
 * actor calls once per `sendTurn()`. This is the standard async-generator-plus-queue pattern for
 * a producer that doesn't know its next value ahead of time; Node has no built-in for this.
 */
function makeInputQueue(): { iterable: AsyncIterable<SDKUserMessage>; push: (message: SDKUserMessage) => void; end: () => void } {
  const queue: PendingInput[] = [];
  let waiter: ((value: PendingInput) => void) | undefined;

  function deliver(item: PendingInput): void {
    if (waiter) {
      const w = waiter;
      waiter = undefined;
      w(item);
    } else {
      queue.push(item);
    }
  }

  const iterable: AsyncIterable<SDKUserMessage> = {
    [Symbol.asyncIterator]() {
      return {
        async next(): Promise<IteratorResult<SDKUserMessage, void>> {
          const next = queue.shift() ?? (await new Promise<PendingInput>((resolve) => (waiter = resolve)));
          if ('end' in next) {
            return { value: undefined, done: true };
          }
          return { value: next.message, done: false };
        },
      };
    },
  };

  return {
    iterable,
    push: (message) => deliver({ message }),
    end: () => deliver({ end: true }),
  };
}

/**
 * The part of a session's permission posture that `setPermissionMode` can change while it runs, and
 * that its PreToolUse gate reads on every call. One mutable object shared by the gate (built before
 * the session exists) and the session, so the two cannot disagree about which mode is in force.
 */
export type PermissionGateState = {
  /** The mode now in force on the gate. Starts as the policy's own `permissions`. */
  permissions: ClaudeHostPolicy['permissions'];
  /** True while in `bypass` entered by a switch AND the conservative bypass floor applies to this
   * session's policy (see `usesDefaultBypassDeny`): the gate then denies the floor's tools itself,
   * because `disallowedTools` can only be set when the session is created. */
  bypassFloor: boolean;
};

/**
 * What the PreToolUse gate does with one call under `state`. Pure, exported for testing.
 *
 * - A gated mode asks the host, exactly as before switching existed.
 * - `bypass` ABSTAINS -- returns no decision at all -- so the CLI's own `bypassPermissions` decides,
 *   the same outcome as a session created under bypass, which has no hook. It deliberately does not
 *   return `allow`: an explicit hook allow is a grant of its own, and abstaining leaves every rule
 *   the CLI would apply in bypass (deny rules included) exactly where they were.
 * - ...except the floor's tools while `bypassFloor` holds, which it denies with a reason naming why.
 */
export function gateDecision(state: PermissionGateState, toolName: string): GateDecision {
  if (state.permissions !== 'bypass') {
    return { kind: 'ask' };
  }
  if (state.bypassFloor && CONSERVATIVE_BYPASS_DENY.includes(toolName)) {
    return {
      kind: 'deny',
      reason: `${toolName} is denied by the conservative bypass floor (CONSERVATIVE_BYPASS_DENY): this session entered bypass by a permission-mode switch and its tool policy stated no restriction. Create the session with tool_policy.unrestricted to decline the floor.`,
    };
  }
  return { kind: 'abstain' };
}

/** The provider-level mode each host-level mode runs as. `policyToBaseOptions` sets exactly this at
 * creation (bypass -> `bypassPermissions`; the gated modes -> `default`, stated explicitly so no
 * settings tier's `permissions.defaultMode` can choose it; `interactive` with `cliPermissionMode`
 * `'auto'` -> `auto`), and `setPermissionMode` switches to it -- never with `'auto'`, since this
 * kernel's `setPermissionMode` refuses every switch on a session created in auto; `setPlanning` leaves
 * plan mode for the creation mode this gives. `cliPermissionMode` changes nothing for any other combination:
 * `cliPermissionModeProblem` refuses `'auto'` outside `interactive` before a session exists. */
export function providerPermissionMode(permissions: ClaudeHostPolicy['permissions'], cliPermissionMode?: ClaudeHostPolicy['cliPermissionMode']): SdkPermissionMode {
  if (permissions === 'bypass') {
    return 'bypassPermissions';
  }
  return permissions === 'interactive' && cliPermissionMode === 'auto' ? 'auto' : 'default';
}

/** Why `setModel`, `listModels` or `applyEffort` failed, for a host that maps failures to its own error
 * codes. */
export class SessionSettingsError extends Error {
  constructor(
    /** `refused`: the request itself is wrong, and the CLI was not asked. `provider_refused`: the CLI
     * did not take it, and its own words are the message. `timed_out`: the CLI has not answered, so the
     * change may still happen. `closed`: the session ended first. */
    readonly kind: 'refused' | 'provider_refused' | 'timed_out' | 'closed',
    message: string,
  ) {
    super(message);
    this.name = 'SessionSettingsError';
  }
}

/** The levels `applyEffort` takes. The CLI accepts any word and ignores what it does not know, so a
 * typo would look like a success. */
const EFFORT_LEVELS: readonly string[] = ['low', 'medium', 'high', 'xhigh', 'max'] satisfies EffortLevel[];
/** An id is one token the CLI resolves; no model has a longer or a spaced one. */
const MODEL_ID_MAX_CHARS = 256;
/** A settings read is one control exchange the CLI answers at once. One that does not answer costs
 * the host a blank, never a hang. */
const SETTINGS_READ_TIMEOUT_MS = 5000;
/** A change of model may wait for the API request the CLI checks an unlisted id with. One that outlasts
 * this frees the changes queued behind it. */
const SETTINGS_CHANGE_TIMEOUT_MS = 25_000;

/** Why `setPermissionMode` refused, for a host that maps failures to its own error codes. */
export class PermissionModeError extends Error {
  constructor(
    /** `refused`: this session cannot make that switch (see `setPermissionMode`). `provider_refused`:
     * the CLI rejected the control request -- its own words are the message. `closed`: the session
     * ended before or while switching. */
    readonly kind: 'refused' | 'provider_refused' | 'closed',
    message: string,
    /** A stable code for a `refused` the wire names on its own: `plan_session` (a session that offers
     * planning, whose mode moves only through setPlanning). Absent for every other refusal. */
    readonly reason?: 'plan_session',
  ) {
    super(message);
    this.name = 'PermissionModeError';
  }
}

/**
 * What a plan session knows of the CLI's permission mode, kept per source because the sources arrive
 * out of order: a PreToolUse hook call is answered as it arrives and carries the mode the CLI is in at
 * that moment, a `system/status` or `system/init` frame waits in the message stream until `pump()` reads
 * it (so it can be older than a hook call already answered), and a `setPlanning` switch is acknowledged
 * before the CLI's own status frame for it. No source overwrites another. One object shared by the
 * session and its gate, like `PermissionGateState`. Read for plan mode's decisions only; reports
 * (`cli_mode_reported`) never come from it.
 */
export class CliModeEvidence {
  /** The mode the last `system/status` or `system/init` read by `pump()` named. */
  private reported: string | undefined;
  /** The mode the last main-thread PreToolUse hook call carried. */
  private hooked: string | undefined;
  /** The model called `EnterPlanMode` (its main-thread hook was seen) and no hook since has named a mode.
   * The hook fires before the CLI moves, and the CLI's status frame saying plan may sit unread, so the
   * call itself is the earliest account of the move. */
  private entered = false;
  /** The targets of the `setPlanning` switches the CLI acknowledged and has not yet been read reporting,
   * oldest first. The CLI reports its switches in the order it made them, each after its
   * acknowledgement, so a frame can only be the report of the OLDEST of them, and only when it names
   * that one's target; any other frame is older than them all and retires nothing. */
  private readonly acknowledged: string[] = [];
  /** How many accounts have come in, and the count at the latest one that said `plan`. */
  private count = 0;
  private planAt = -1;

  constructor(initial: string | undefined) {
    this.reported = initial;
    this.note(initial);
  }

  fromReport(mode: string): void {
    this.reported = mode;
    if (this.acknowledged[0] === mode) this.acknowledged.shift();
    this.note(mode);
  }

  fromHook(mode: string): void {
    this.hooked = mode;
    this.entered = false;
    this.note(mode);
  }

  /** The model's own `EnterPlanMode` call, seen at its main-thread hook (after that hook's mode). */
  fromModelEntry(): void {
    this.entered = true;
    this.note('plan');
  }

  fromAcknowledgement(mode: string): void {
    this.acknowledged.push(mode);
    this.note(mode);
  }

  /** A point to ask `mayBePlanning` about later: what has come in since. */
  mark(): number {
    return this.count;
  }

  /** True when any account says plan now (a pending acknowledgement among them), or one has said it
   * since `since`: unsure, a plan session treats the CLI as planning, which only ever withholds an
   * allow. A hook call that names no mode is no account at all. */
  mayBePlanning(since?: number): boolean {
    return (
      this.acknowledged.includes('plan') ||
      this.reported === 'plan' ||
      this.hooked === 'plan' ||
      this.entered ||
      (since !== undefined && this.planAt > since)
    );
  }

  /** The mode the CLI is in by what it acknowledged and reported: the newest acknowledged switch while
   * any is still unreported, else the last report. */
  current(): string | undefined {
    return this.acknowledged.length > 0 ? this.acknowledged[this.acknowledged.length - 1] : this.reported;
  }

  private note(mode: string | undefined): void {
    this.count += 1;
    if (mode === 'plan') this.planAt = this.count;
  }
}

/** The permission modes a CLI hook call can name that this kernel knows (the SDK's `PermissionMode`). A
 * plan session reads any other value, or none, as possibly plan. */
const KNOWN_CLI_MODES: readonly string[] = Object.freeze(['default', 'acceptEdits', 'bypassPermissions', 'plan', 'dontAsk', 'auto'] satisfies SdkPermissionMode[]);

/** How long `setPlanning` waits for the CLI to acknowledge a switch. One it has not acknowledged by then
 * may still happen; the CLI's own report of its mode says whether it did. */
export const PLANNING_SWITCH_TIMEOUT_MS = 15_000;

/** The stable reasons `setPlanning` refuses with before the CLI is asked (`PlanningError` kind `refused`). */
export type PlanningRefusalReason = 'planning_not_offered' | 'planning_turn_running' | 'planning_interaction_pending' | 'planning_already';

/** Why `setPlanning` failed, for a host that maps failures to its own error codes. */
export class PlanningError extends Error {
  constructor(
    /** `refused`: the switch cannot be made now, and the CLI was not asked; `reason` is one of
     * `PlanningRefusalReason`. `provider_refused`: the CLI rejected it, and `reason` is its own words.
     * `timed_out`: the CLI did not acknowledge within `PLANNING_SWITCH_TIMEOUT_MS`, so it may still
     * switch. `closed`: the session ended before or while switching. */
    readonly kind: 'refused' | 'provider_refused' | 'timed_out' | 'closed',
    readonly reason: string,
    message: string = reason,
  ) {
    super(message);
    this.name = 'PlanningError';
  }
}

/**
 * The `system/init` capability with which the CLI says it reports the fate of every queued user
 * message that carries a uuid, as `command_lifecycle` frames on its output stream (`queued`, `started`,
 * then one of `completed`, `cancelled`, `discarded`, `refused`). The frame is marked internal and is
 * missing from the SDK's public message union, but the SDK passes it through its iterator unchanged.
 * Steering depends on it: without the frames nothing says whether a steered message reached the model
 * or which turn it ran in. Read per session from the CLI's own report on every `system/init`, so a CLI
 * that stops sending it turns steering off instead of leaving messages unaccounted for.
 */
export const CLI_MESSAGE_LIFECYCLE_CAPABILITY = 'msg_lifecycle_v1';

/**
 * The oldest CLI version known to advertise `CLI_MESSAGE_LIFECYCLE_CAPABILITY` and emit the frames:
 * the CLI bundled in agent SDK 0.3.252 (2.1.252), whose binary lists it among its init capabilities
 * and forwards every lifecycle callback as a `command_lifecycle` frame; 2.1.293 does the same. Read from
 * the binaries, not run. It is the floor of the supported CLI range, so a sidecar whose CLI is inside
 * that range passes it. The sidecar uses it only for the handshake's per-process promise
 * (`steer_turn`); each session still waits for its own CLI to advertise the capability before it
 * accepts a steer.
 */
export const STEER_MIN_CLI_VERSION = '2.1.252';

/** The stable names of `steerTurn`'s refusals that have one (the sidecar's `ErrorDetail.reason`). */
export type SteerRefusalReason =
  | 'steer_client_message_id_missing'
  | 'steer_expected_turn_id_missing'
  | 'steer_text_empty'
  | 'steer_client_message_id_reused'
  | 'cli_lifecycle_not_reported'
  | 'first_turn_held';

/** Why `steerTurn` refused. Nothing was sent to the CLI in any of these cases. */
export class SteerError extends Error {
  constructor(
    /** `closed`: the session ended. `no_active_turn`: nothing is running, so the message is a turn of
     * its own (`sendTurn`). `turn_mismatch`: a turn is running but not the one the caller named (the
     * one it meant has ended). `unavailable`: this session cannot steer now (`reason` says why:
     * `cli_lifecycle_not_reported` -- its CLI has not said in a `system/init` that it reports message
     * lifecycles, which includes no `system/init` yet; `first_turn_held` -- the first turn is still
     * held for the account probe). `invalid`: the request itself is unusable; `reason` names the rule. */
    readonly kind: 'closed' | 'no_active_turn' | 'turn_mismatch' | 'unavailable' | 'invalid',
    message: string,
    readonly reason: SteerRefusalReason | '' = '',
  ) {
    super(message);
    this.name = 'SteerError';
  }
}

/** One message sent with `steerTurn`, from the moment it is pushed until its fate is known. Keyed by
 * the uuid the session gave it on the way to the CLI, which is what the CLI's lifecycle frames name. */
type SteeredMessage = {
  clientMessageId: string;
  /** The turn that was running when it was steered. */
  steeredInto: string;
  state: 'pending' | 'delivered' | 'dropped';
};

/** A turn the session opened by itself, because steered messages will run after the turn they were
 * steered into ended. `delivered` counts the steered messages that started in it; while it is 0 the CLI
 * has not begun the turn, and if every message it was opened for is dropped the session ends it. */
type FollowUpTurn = { turnId: string; delivered: number };

const DROP_STATES: ReadonlySet<string> = new Set(['cancelled', 'discarded', 'refused']);

/** The slash-command list in a value the SDK handed over, or `undefined` when it is not a list. Entries
 * without a usable name are skipped; the other fields default to empty. */
function slashCommandsOf(raw: unknown): SlashCommandInfo[] | undefined {
  if (!Array.isArray(raw)) {
    return undefined;
  }
  return raw.flatMap((entry: unknown) => {
    const command = entry as { name?: unknown; description?: unknown; argumentHint?: unknown; aliases?: unknown } | null;
    if (command === null || typeof command !== 'object' || typeof command.name !== 'string' || command.name === '') {
      return [];
    }
    return [
      {
        name: command.name,
        description: typeof command.description === 'string' ? command.description : '',
        argumentHint: typeof command.argumentHint === 'string' ? command.argumentHint : '',
        aliases: Array.isArray(command.aliases) ? command.aliases.filter((alias): alias is string => typeof alias === 'string') : [],
      },
    ];
  });
}

/**
 * Per-session behaviour `createSession` switches on, grouped so the constructor does not grow a
 * positional parameter per feature.
 */
export type SessionGuards = {
  /** Which account the provider authenticated as, being asked. When present, every session_ready
   * carries the answer (or says it is not in yet), and termination cancels the probe. */
  accountProbe?: AccountProbe;
  /** With `accountProbe`: hold the FIRST turn's message until `identity` settles, so the provider
   * sees no input -- and spends nothing -- before the account is known. `createSession` sets it
   * from `holdsFirstTurnForAccount`; without it the probe runs alongside the turn and nothing waits. */
  holdFirstTurnForAccount?: boolean;
  /** When set, the exact tool names every system/init may report (see `permittedInitTools`). Any
   * other tool, or no tools list at all, closes the session with `tool_policy_violation`. */
  permittedInitTools?: readonly string[];
  /** With `permittedInitTools`: the tool names every system/init MUST report (see
   * `requiredInitTools`). Any one missing closes the session with `tool_policy_violation` too. */
  requiredInitTools?: readonly string[];
  /** With `permittedInitTools`: the MCP servers system/init must report, exactly (see
   * `expectedInitMcpServers`). A tool is theirs when its server part (`mcpToolServer`) is one of
   * them; each must be `connected` with at least one tool, and any other server closes the session
   * too. Absent is the empty set: a verified session then fails on any MCP server at all. */
  expectedMcpServers?: readonly string[];
  /** Enables `setPermissionMode`: the gate's shared state and the policy the session was created
   * with. Absent (a session built directly in a test), `setPermissionMode` refuses. */
  permissionSwitch?: { state: PermissionGateState; policy: Readonly<ClaudeHostPolicy> };
  /** The tool options the session handed the SDK. When present, every session_ready reports them as
   * `effectiveToolOptions`, so a host reads what was applied instead of re-deriving it from its
   * request. */
  effectiveToolOptions?: EffectiveToolOptions;
  /** The setting tiers and profile the session was created with. When present, every session_ready
   * reports them as `effectiveSessionOptions`. */
  effectiveSessionOptions?: EffectiveSessionOptions;
  /** Translate `system/permission_denied` into `permission_denied` events (see
   * `permissionDeniedEventsFor`). Absent or false: the `provider_notice` it always was. */
  permissionDeniedEvents?: boolean;
  /** The route this session's structured questions and plans take to the host, when it offers any. */
  interactionPort?: InteractionPort;
  /** The session offers plan mode (`planOffered`): `setPlanning` moves it into and out of plan, and
   * `setPermissionMode` refuses. Needs `permissionSwitch`, whose policy names the mode plan mode
   * returns to. */
  planOffered?: boolean;
  /** What the session knows of the CLI's permission mode, shared with the session's gate, which adds
   * the mode each main-thread hook call carries (see `CliModeEvidence`). Absent, the session keeps its
   * own. */
  cliModeEvidence?: CliModeEvidence;
  /** The calls to the tools this session's host declared, when it declared any. */
  clientToolPort?: ClientToolPort;
  /** Where the session's log lines go (each says once that the CLI did not report something the turn
   * rules use). Absent: standard error. */
  onDiagnostic?: (line: string) => void;
  /** The CLI was told this host stops background tasks one at a time (`perTaskStopAffordance`), so
   * an interrupt leaves them running and must leave their pending permissions and questions open too
   * (see `interrupt`). Absent or false: an interrupt settles everything pending, as the CLI kills
   * those tasks. */
  interruptSparesBackgroundTasks?: boolean;
};

/**
 * Whether a session holds its first turn until the account probe answers: only a completion-shaped
 * one -- an explicit EMPTY allow list, or an output format. Those are the sessions that must not
 * spend before the account is known (consumer spec §6.3 P2), and a bounded wait on a slow CLI is
 * theirs to pay. Every other session -- the investigator chain's `unrestricted`, Neovibe's
 * interactive ones -- asks alongside its first turn and never waits, so a CLI whose accountInfo()
 * is slow or hangs cannot delay them (spec §6.3: that chain's behaviour stays unchanged).
 */
export function holdsFirstTurnForAccount(config: Pick<ClaudeSessionConfig, 'policy' | 'outputFormat'>): boolean {
  const allow = config.policy.toolPolicy?.allow;
  return (allow !== undefined && allow.length === 0) || config.outputFormat !== undefined;
}

export class ClaudeRuntimeSession {
  private readonly backgroundTasks = new BackgroundTasks();
  /** Which turn is open and whose it is: one the client sent, a follow-up for steered messages, or one
   * the CLI started by itself. See `TurnTracker`. */
  private readonly turns = new TurnTracker(() => randomUUID(), this.backgroundTasks);
  /** True while any turn is open, a turn the CLI started by itself included, so a `sendTurn` then is
   * refused rather than labelling the CLI's remaining output with a turn of its own. */
  private get turnInProgress(): boolean {
    return this.turns.open !== undefined;
  }
  private get currentTurnId(): string | undefined {
    return this.turns.open?.id;
  }
  private readonly events: ClaudeRuntimeEvent[];
  private readonly inputQueue: ReturnType<typeof makeInputQueue>;
  private readonly permissionBroker: PermissionBroker;
  /** Events produced OUT OF BAND -- that is, by anything other than translating a message the
   * provider just sent us. `pump()` is the only channel this poll-only actor gives a caller to
   * learn about anything new, so an event that never passes through here is invisible to every
   * consumer. `pump()` drains this buffer into its own return value on every call; entries land in
   * `this.events` only once `pump()` does that draining, same as every other event this class
   * produces.
   *
   * Three producers: `PermissionBroker`'s `emit` callback (wired in `createSession`), `close()`'s
   * own terminal events, and -- since 2026-09-11 -- `sendTurn()`'s `turn_started`.
   *
   * That last one used to push straight into `this.events`, justified as "a synchronous call's own
   * caller already knows about its own event". True when this class had exactly one caller. It
   * stopped being true the moment the gRPC sidecar added `WatchSessionEvents`: a broadcast
   * subscriber is not the caller of `sendTurn` and has no other way to learn a turn began. Measured
   * against a real sidecar and a real CLI: two real turns produced zero `turn_started` events on
   * the wire, while `turn_completed` (which travels the normal translation path) arrived for both.
   * Downstream that means a client can never light a "turn in progress" indicator, gate a Stop
   * button, or reject a concurrent turn from authoritative state.
   *
   * The name is now a misnomer -- it is not permission-specific and has not been since `close()`
   * started using it. Left alone deliberately to keep this fix a small, obvious diff; whoever
   * renames it should call it something like `pendingOutOfBandEvents`. Do NOT "restore" any
   * producer to `this.events`: that is precisely the bug. */
  private readonly pendingPermissionEvents: ClaudeRuntimeEvent[];
  /** True once `close()` has been explicitly called -- used ONLY to pick the right
   * `SessionCloseReason` label (`closed_by_host` vs `provider_exited`) once the underlying
   * generator reports `done`; the actual termination bookkeeping is `terminal` below. */
  private closed = false;
  /** True once `terminate()` has actually run to completion, via ANY of its three call sites
   * (`close()`, a clean provider exit, or a provider failure). Latches so termination can only
   * ever happen once: `terminate()` itself checks this first and no-ops on a repeat call, and
   * `pump()`/`sendTurn()` check it to refuse further work on an already-dead session instead of
   * re-running cleanup, re-emitting `session_closed`, or accepting a turn that will never run. */
  private terminal = false;
  /** Reentrancy guard -- `pump()` is documented as a poll-only actor with no internal concurrency
   * of its own; nothing stops a careless caller (e.g. a gRPC sidecar with concurrent request
   * handlers, the actual named next consumer of this package) from calling `pump()` twice before
   * the first call resolves. Without this guard, two overlapping calls would both drain the SAME
   * `pendingNext`/query messages and both append them to `this.events`, duplicating every event.
   * Set/cleared synchronously around `pump()`'s own body -- a second call made while the first is
   * still in flight returns `[]` immediately rather than touching any shared state. */
  private pumping = false;
  /** Whether this session asked the SDK for partial messages. Decides which of the two copies of
   * assistant text -- the stream events or the completed message -- is translated. */
  private partialStreaming = false;
  /** Whether a stream_event has produced a text/thinking delta since the last assistant message.
   *  See TranslationContext.streamedSinceLastAssistant for why the suppression needs it. */
  private streamedSinceLastAssistant = false;
  /** The turn that saw the main stream start; an id from an earlier turn cannot replace text. */
  private mainStreamTurnId: string | undefined;
  /** The one `rawQuery.next()` call currently in flight, if any -- reused across `pump()` calls
   * rather than issuing a fresh `.next()` call every time one is outstanding. Empirically required
   * against the real SDK (Task 3 Step 4/6's real-CLI run): the real `Query`'s `next()` does not
   * queue concurrent calls the way this package's own fake (`tests/fakeQuery.ts`) or a native
   * `async function*` generator would -- a second `.next()` call issued before the first settles
   * silently orphans the first call's promise, so no message the CLI already produced is ever
   * delivered to a caller that keeps calling `.next()` again on every non-blocking poll. Holding at
   * most one in-flight call here, and only starting a new one once the previous settles, keeps
   * `pump()` itself non-blocking (a call with nothing ready still returns immediately) while never
   * having more than one outstanding call against `rawQuery` at a time. */
  private pendingNext: ReturnType<MinimalQuery['next']> | undefined;
  /** How `pendingNext` ended, once it has: written by the one reaction `startNext()` attaches to it, read by
   * every later `pump()`. A poll must not attach a reaction of its own to a call that stays pending for as
   * long as the session is idle (a `Promise.race` against it does): V8 keeps every reaction on a pending
   * promise until it settles, so a poll every 20 ms retains about 250 bytes each, for ever, with no garbage
   * for a collector to find. */
  private pendingNextOutcome: { ok: true; value: IteratorResult<SDKMessage, void> } | { ok: false; error: unknown } | undefined;

  constructor(
    private readonly rawQuery: MinimalQuery,
    inputQueue: ReturnType<typeof makeInputQueue>,
    permissionBroker: PermissionBroker,
    initialEvents: ClaudeRuntimeEvent[],
    pendingPermissionEvents: ClaudeRuntimeEvent[],
    partialStreaming = false,
    /** What this session asked to resume, if anything. Carried so the session can say whether the
     * resume actually took hold: before this, `createSession` read `config.resume`, handed it to
     * the SDK, and then forgot it -- nothing downstream held the requested id, so nothing could
     * compare an observed session id against it or attribute a provider failure to the resume. */
    resumeIntent?: ResumeIntent,
    guards: SessionGuards = {},
  ) {
    this.inputQueue = inputQueue;
    this.permissionBroker = permissionBroker;
    this.events = initialEvents;
    this.pendingPermissionEvents = pendingPermissionEvents;
    // Must match the `includePartialMessages` this session's own options carry. Passed rather than
    // re-derived so the two cannot disagree: a session that asked for partials but translates as if
    // it did not would drop every assistant character, and the reverse would double them.
    this.partialStreaming = partialStreaming;
    this.resumeIntent = resumeIntent;
    this.accountProbe = guards.accountProbe;
    this.permittedInitTools = guards.permittedInitTools;
    this.requiredInitTools = guards.requiredInitTools ?? [];
    this.expectedMcpServers = guards.expectedMcpServers ?? [];
    // Registered here, before any sendTurn can register its own continuation on the same promise,
    // so by the time a held turn is released the settled identity is already recorded.
    void this.accountProbe?.identity.then((identity) => {
      this.settledAccountIdentity = identity;
    });
    this.holdFirstTurnForAccount = guards.holdFirstTurnForAccount === true;
    this.permissionSwitch = guards.permissionSwitch;
    this.planOffered = guards.planOffered === true && guards.permissionSwitch !== undefined;
    this.effectiveToolOptions = guards.effectiveToolOptions;
    this.effectiveSessionOptions = guards.effectiveSessionOptions;
    this.permissionDeniedEvents = guards.permissionDeniedEvents === true;
    this.interactionPort = guards.interactionPort;
    this.clientToolPort = guards.clientToolPort;
    this.interruptSparesBackgroundTasks = guards.interruptSparesBackgroundTasks === true;
    this.onDiagnostic = guards.onDiagnostic ?? ((line) => console.warn(`claude-runtime: ${line}`));
    // The CLI reports membership changes only. Each new query begins with an explicit empty
    // roster, including a query created to resume a session after its earlier process ended.
    this.pushEarly({ type: 'background_tasks_changed', tasks: [] });
    // What the session was created to run: a status frame saying the same moves nothing.
    const created = guards.permissionSwitch?.policy;
    if (created !== undefined) this.lastCliMode = providerPermissionMode(created.permissions, created.cliPermissionMode);
    this.cliModeEvidence = guards.cliModeEvidence ?? new CliModeEvidence(undefined);
    if (this.lastCliMode !== undefined) this.cliModeEvidence.fromReport(this.lastCliMode);
    this.refreshEffort();
    // Asked at once: the answer needs only the SDK's initialize exchange, which every session makes
    // before its first turn, so a consumer has the list before it has typed anything. A failure says
    // so once and leaves the list to a later `system/commands_changed`. A query object without the
    // method (a stand-in written before it was asked for) gets no list rather than a broken session.
    if (typeof this.rawQuery.supportedCommands !== 'function') {
      return;
    }
    this.rawQuery.supportedCommands().then(
      (raw) => {
        const commands = slashCommandsOf(raw);
        if (this.terminal || this.commandsChangedSeen) {
          return;
        }
        if (commands === undefined) {
          this.pendingPermissionEvents.push({ type: 'provider_notice', kind: 'verdandi_commands', subtype: 'unreadable', raw: null });
          return;
        }
        this.pushEarly({ type: 'commands_updated', commands, source: 'initialize' });
      },
      () => {
        if (!this.terminal) {
          this.pendingPermissionEvents.push({ type: 'provider_notice', kind: 'verdandi_commands', subtype: 'unavailable', raw: null });
        }
      },
    );
  }

  /** The effort the CLI last said it will use, for a `session_ready` whose `system/init` has none. */
  private lastEffort: string | undefined;
  /** The permission mode the CLI last reported, by `system/init` or by a `system/status` frame. */
  private lastCliMode: string | undefined;
  /** See `SessionGuards.cliModeEvidence`. */
  private readonly cliModeEvidence: CliModeEvidence;
  /** A slash command went in: it may have changed the effort, so the turn's end reads it again. */
  private settingsMayHaveChanged = false;
  /** Serialises the changes, so overlapping ones reach the CLI in call order and each reads back
   * what it left. */
  private settingsChain: Promise<unknown> = Promise.resolve();
  /** The latest settings read begun: only its answer may set `lastEffort`, since an older one that
   * arrives late says what held before a change. */
  private settingsRead = 0;
  private markEnded: () => void = () => {};
  /** Settles when the session ends, so a control request the CLI will now never answer holds nothing. */
  private readonly ended = new Promise<void>((resolve) => {
    this.markEnded = resolve;
  });

  /** Set by the first `system/commands_changed`: from then on the initialize answer is stale. */
  private commandsChangedSeen = false;
  /** Whether the latest `system/init` listed `CLI_MESSAGE_LIFECYCLE_CAPABILITY`. False until one has. */
  private lifecycleReported = false;
  /** Recent sends whose lifecycle frames need no separate event; insertion order bounds the history. */
  private readonly sentUuids = new Set<string>();
  /** Every message sent with `steerTurn`, by the uuid it went to the CLI with. */
  private readonly steered = new Map<string, SteeredMessage>();
  /** The client ids `steerTurn` has accepted on this session, so one cannot be used twice. */
  private readonly steeredClientIds = new Set<string>();
  /** The current turn when the session opened it for steered messages; `undefined` otherwise. */
  private followUp: FollowUpTurn | undefined;

  private readonly permissionDeniedEvents: boolean;
  private readonly interactionPort: InteractionPort | undefined;
  private readonly clientToolPort: ClientToolPort | undefined;
  /** See `SessionGuards.interruptSparesBackgroundTasks`. */
  private readonly interruptSparesBackgroundTasks: boolean;
  private readonly onDiagnostic: (line: string) => void;

  private readonly effectiveToolOptions: EffectiveToolOptions | undefined;

  private readonly effectiveSessionOptions: EffectiveSessionOptions | undefined;

  private readonly permissionSwitch: SessionGuards['permissionSwitch'];
  /** See `SessionGuards.planOffered`. */
  private readonly planOffered: boolean;
  /** Serialises `setPermissionMode` calls, so two overlapping switches apply in call order and the
   * gate never ends up describing the one the CLI did not end up in. */
  private permissionModeChain: Promise<unknown> = Promise.resolve();
  /** The API message id of the partial-streaming message in flight, per `parent_tool_use_id` (''
   * for the main thread), from each stream's `message_start`. See TranslationContext.streamMessageId. */
  private readonly streamMessageIds = new Map<string, string>();
  /** Where the main thread's API request stands; see `ApiRequestProgressReader`. */
  private readonly apiRequestProgress = new ApiRequestProgressReader();
  /** How full the main thread's context is; see `ContextUsageReader`. */
  private readonly contextUsage = new ContextUsageReader();
  /** The block index of the last text block that streamed a delta, per stream like `streamMessageIds`,
   * cleared at each `message_start`. See TranslationContext.streamTextBlockIndex. */
  private readonly streamTextBlockIndexes = new Map<string, number | null>();
  /** The child streams (by `streamMessageIds` key) that produced a text or thinking delta since their
   * own last complete message, bounded like `parentTurns`. */
  private readonly childStreamed = new Set<string>();
  private resetConversationId: string | undefined;
  /** Parent calls outlive their turns when agents run in the background. Keep their original turn
   * until session end, bounded in insertion order so long sessions cannot grow this history forever. */
  private readonly parentTurns = new Map<string, string>();

  private readonly accountProbe: AccountProbe | undefined;
  private readonly permittedInitTools: readonly string[] | undefined;
  private readonly requiredInitTools: readonly string[];
  private readonly expectedMcpServers: readonly string[];
  /** Set by translateOne when a system/init breaks `permittedInitTools`; pump() then terminates the
   * session before translating anything else. */
  private toolPolicyViolation: string | undefined;
  private settledAccountIdentity: AccountIdentity | undefined;
  /** The first turn, while its message waits for the account probe. Cleared when the message is
   * delivered, and by interrupt()/terminate() -- either of which means it is never delivered. */
  private heldFirstTurn: { turnId: string } | undefined;
  /** SessionGuards.holdFirstTurnForAccount, fixed at construction. False for every session that is
   * not completion-shaped: its first turn is never held. */
  private readonly holdFirstTurnForAccount: boolean;

  /** The provider's account identity once known; `undefined` for a session built without an
   * account probe. Settles no later than the probe's own timeout. */
  accountIdentity(): Promise<AccountIdentity | undefined> {
    return this.accountProbe?.identity ?? Promise.resolve(undefined);
  }

  /** Why this session ended, or `undefined` while it is alive. Set synchronously by the same step
   * that ends the session (and that settles the account probe), so code resuming after that probe
   * settled already sees it -- unlike anything a host removes in a later callback. */
  closeReason(): SessionCloseReason | undefined {
    return this.terminalReason;
  }

  private terminalReason: SessionCloseReason | undefined;

  private readonly resumeIntent: ResumeIntent | undefined;
  /** At most one `resume_outcome` per session. A rejection is followed by a provider failure, and
   * both paths want to report -- without this latch the caller would see the same verdict twice,
   * or worse, a REJECTED followed by an INITIALIZATION_FAILED contradicting it. */
  private resumeOutcomeEmitted = false;

  /** Emits the resume verdict, once, into the sink the current `pump()` is about to return.
   *
   * A no-op for a session that never asked to resume, and for a second call. Pushed into `sink`
   * rather than `this.events` for the same reason every other terminal event is: an event that
   * only reaches `this.events` is invisible to a `pump()`-only consumer, which is every consumer. */
  private emitResumeOutcome(
    sink: ClaudeRuntimeEvent[],
    status: 'attached' | 'rejected' | 'initialization_failed',
    extra: { attachedProviderSessionId?: string; detail?: string } = {},
  ): void {
    if (this.resumeIntent === undefined || this.resumeOutcomeEmitted) {
      return;
    }
    this.resumeOutcomeEmitted = true;
    sink.push({
      type: 'resume_outcome',
      requestedProviderSessionId: this.resumeIntent.providerSessionId,
      status,
      forked: this.resumeIntent.fork,
      ...extra,
    });
  }

  /** Non-blocking drain, mirroring the neovibe Rust sibling's own `AgentSession::pump()` shape --
   * pulls every message currently available from the real SDK's async generator, translates it,
   * and returns the resulting events. Also drains `pendingPermissionEvents` -- confirmed via a
   * disposable real-CLI probe (see task report) that `PreToolUse`'s hook callback fires over the
   * SDK's own control channel, entirely independent of the `rawQuery.next()` message stream this
   * loop otherwise drains; a `permission_requested` that only ever reached `this.events` (visible
   * via `eventLog()`) but never `pump()`'s own return left a real caller with no way to ever learn
   * a tool call was blocked awaiting a decision, since this poll-only actor has no internal timer
   * or callback of its own to push that information out any other way. A caller (Task 4's
   * HTTP/gRPC-facing host, not built in this plan) polls this on its own schedule. */
  async pump(): Promise<ClaudeRuntimeEvent[]> {
    // Reentrancy guard first, unconditionally -- a second concurrent call arriving while another
    // is already in flight touches NO shared state at all, terminal or not (see the `pumping`
    // field's own doc comment for why this must stay a hard precondition rather than being
    // combined with the terminal check below).
    if (this.pumping) {
      return [];
    }
    this.pumping = true;
    const drained: ClaudeRuntimeEvent[] = [];
    try {
      // Drain anything buffered out-of-band BEFORE deciding whether to continue -- this must
      // happen even when already terminal. `close()` (unlike the `done`/catch branches below,
      // which run from inside this very call's own loop) is called out of band and funnels its
      // own `session_closed` (and any synthesized `turn_completed`) into this SAME
      // `pendingPermissionEvents` buffer rather than pushing directly into `this.events` -- see
      // `close()`'s own comment for why. Without this unconditional pre-check, a terminal
      // short-circuit here would strand that event forever: verified head-to-head by a
      // whole-branch re-review that a host calling `close()` then polling `pump()` for
      // confirmation got the terminal event back within 5 polls before this fix's predecessor,
      // and never within 184 polls after it (the previous round's unconditional `if (this.terminal)
      // return [];` guard). A second poll after the buffer is drained still correctly returns
      // `[]` -- once emptied, this line is a no-op, same as it always was mid-loop below.
      this.drainPendingPermissionEvents(drained);
      if (this.terminal) {
        this.events.push(...drained);
        return drained;
      }
      while (true) {
        this.drainPendingPermissionEvents(drained);
        if (this.pendingNext === undefined) {
          this.startNext();
        }
        let next: IteratorResult<SDKMessage, void> | typeof TIMEOUT;
        try {
          next = await this.settledNextOrTimeout();
        } catch (err) {
          // The provider's own words about WHY, recovered rather than discarded. This catch used to
          // bind nothing at all (`} catch {`), which threw away the single string that
          // distinguishes a refused resume from any other provider death: the SDK rejects with
          // `Claude Code returned an error result: No conversation found with session ID: <id>`.
          // Everything needed to tell a user "that conversation is gone" from "the provider broke"
          // was present and dropped on the floor.
          this.emitResumeOutcome(drained, classifyResumeFailure(err), { detail: describeError(err) });
          // Global Constraint: fail closed even when the raw provider itself is what failed, and
          // the event loop must not end the session with an unhandled error. `pump()` itself must
          // not throw here -- this package's whole design tells callers about problems via
          // events, not exceptions. `terminate()` handles clearing `pendingNext`, fail-closing
          // permissions, releasing the raw query, and (if a turn was in flight) synthesizing its
          // terminal event -- see that method's own doc comment.
          this.terminate('provider_failed', 'provider_failed', drained);
          break;
        }
        if (next === TIMEOUT) {
          break;
        }
        // This call settled -- clear it so the next loop iteration (or the next pump() call, if
        // this iteration's drain ends here) starts a fresh one instead of re-awaiting a done promise.
        this.pendingNext = undefined;
        this.pendingNextOutcome = undefined;
        // What happened while this call waited, and must come before what it read: a turn_started
        // from sendTurn (the message just read may already be that turn's), the initial command list
        // (older than a commands_changed just read). See `pushEarly`.
        this.drainEarlyEvents(drained);
        if (next.done) {
          // Spec §7.3 lists a clean child exit as a fail-closed trigger alongside an SDK query
          // throw -- this must terminate exactly the same way the catch branch above does, not
          // just report a `session_closed` event and leave everything else (pending permissions,
          // the input queue, an in-flight turn) untouched. The reason label still distinguishes a
          // host-initiated close from the provider ending on its own (see `terminate()`'s own
          // comment on why this branch is, in practice, the only one that ever passes
          // `provider_exited` -- `close()` already latches `terminal` before this code can run).
          // A resume whose provider exited before ever reporting a session id never attached. Not
          // a rejection: the provider said nothing about the id, so claiming it does not exist
          // would be inventing a reason.
          if (!this.closed) {
            this.emitResumeOutcome(drained, 'initialization_failed', {
              detail: 'the provider exited before reporting a session id',
            });
          }
          this.terminate(this.closed ? 'closed_by_host' : 'provider_exited', this.closed ? 'cancelled_by_session_close' : 'provider_failed', drained);
          break;
        }
        drained.push(...this.translateOne(next.value));
        if (this.toolPolicyViolation !== undefined) {
          // Right after the offending session_ready (already in `drained`, so the caller sees the
          // tools that were reported) and before any further message of the turn is read. Closing
          // the query ends the CLI process, so nothing the model does next can run.
          this.terminate('tool_policy_violation', 'cancelled_by_session_close', drained);
          break;
        }
      }
      // Catches a permission event emitted during the loop's final (TIMEOUT-triggering) await,
      // which the top-of-iteration drain above cannot have seen since it runs before that await
      // starts. A no-op after `terminate()` already ran in this same call, since that already
      // drained everything into `drained` directly.
      this.drainPendingPermissionEvents(drained);
      this.events.push(...drained);
      return drained;
    } finally {
      this.pumping = false;
    }
  }

  /** Starts the one outstanding `rawQuery.next()` call and records how it ends. The only reaction ever
   * attached to it; a call that `terminate()` has dropped records nothing. */
  private startNext(): void {
    const call = this.rawQuery.next();
    this.pendingNext = call;
    this.pendingNextOutcome = undefined;
    call.then(
      (value) => {
        if (this.pendingNext === call) {
          this.pendingNextOutcome = { ok: true, value };
        }
      },
      (error: unknown) => {
        if (this.pendingNext === call) {
          this.pendingNextOutcome = { ok: false, error };
        }
      },
    );
  }

  /** What `pendingNext` has produced if it has settled, `TIMEOUT` if it has not, and its rejection thrown.
   * One turn of the microtask queue passes first, so a call that settled just before this poll is seen. */
  private async settledNextOrTimeout(): Promise<IteratorResult<SDKMessage, void> | typeof TIMEOUT> {
    await undefined;
    const outcome = this.pendingNextOutcome;
    if (outcome === undefined) {
      return TIMEOUT;
    }
    if (!outcome.ok) {
      throw outcome.error;
    }
    return outcome.value;
  }

  /**
   * The single place every path that ends this session funnels through: an explicit `close()`, a
   * clean provider exit (`rawQuery.next()` resolving `{ done: true }`), and a provider failure
   * (`rawQuery.next()` rejecting) all need to behave identically otherwise, and previously didn't
   * (a whole-branch review caught the clean-exit path skipping fail-close/cleanup entirely, and
   * the provider-failure path flushing its permission-resolution event somewhere a pump()-only
   * consumer could never see it).
   *
   * - Fails closed: denies every still-pending permission request (`failAllPending`).
   * - Flushes `pendingPermissionEvents` into `sink`, then pushes its own `turn_completed`
   *   (if applicable) and `session_closed` onto that SAME `sink` too. For the two `pump()` call
   *   sites, `sink` is `drained` -- the array that very call is about to return -- so a
   *   `permission_resolved` this call's own `failAllPending` just produced is visible to a
   *   pump()-only consumer in the SAME call, not stranded in `this.events` where it would be
   *   invisible to anyone who only ever reads `pump()`'s return value (the bug a prior review
   *   round fixed for these two paths). For `close()`, `sink` is `pendingPermissionEvents`
   *   itself, NOT `this.events` -- `close()` runs out of band (not from inside a `pump()` call's
   *   own loop), so there is no `drained` array it could push into; routing its own terminal
   *   events into the SAME buffer the permission broker already uses means the very next
   *   `pump()` call's own top-of-call drain (see `pump()`'s own comment) picks them up and
   *   returns them, rather than leaving them sitting only in `this.events` where a host polling
   *   `pump()` for close() confirmation would never see them (the bug THIS round's fix
   *   addresses). Either way, exactly one write into `this.events` ever happens for any of these
   *   events -- whichever `pump()` call's own top-of-call or end-of-loop
   *   `this.events.push(...drained)` eventually drains them, once.
   * - Ends the input queue and best-effort closes the raw query (swallowing a throw -- a
   *   provider that already failed once might throw again on `close()`, or might not; this is a
   *   reclaim attempt, not a functioning assumption to build on, matching the asymmetric
   *   caution `close()` itself already applies in the other direction by never assuming
   *   `Query.close()` is repeat-safe).
   * - If a turn was in flight when termination happens, synthesizes `turn_completed` with
   *   outcome `'failed'` -- otherwise a host polling until `turn_completed` (exactly what this
   *   package's own real-CLI tests do) spins to its deadline, since nothing else will ever
   *   produce that event for a turn the provider never got to finish.
   * - Latches `this.terminal` FIRST, so this can only ever run to completion once, regardless of
   *   which call site reaches it or how many times `pump()` is polled afterward.
   */
  private terminate(
    reason: SessionCloseReason,
    permissionOutcome: Extract<PermissionOutcome, 'cancelled_by_interrupt' | 'cancelled_by_session_close' | 'provider_failed'>,
    sink: ClaudeRuntimeEvent[],
  ): void {
    if (this.terminal) {
      return;
    }
    this.terminal = true;
    this.markEnded();
    this.terminalReason = reason;
    this.pendingNext = undefined;
    this.pendingNextOutcome = undefined;
    this.parentTurns.clear();
    this.childStreamed.clear();
    this.permissionBroker.failAllPending(permissionOutcome);
    this.interactionPort?.failAll(INTERACTION_FAIL_CAUSE[permissionOutcome]);
    // Before the drain, so every settled event precedes `session_closed`.
    this.clientToolPort?.failAll(INTERACTION_FAIL_CAUSE[permissionOutcome]);
    this.drainPendingPermissionEvents(sink);
    // A first turn still held for the account probe is never delivered now; the turnInProgress
    // branch below reports it failed like any other turn this termination cut short. The probe
    // itself is released, so a dead session's deadline timer cannot keep the process alive.
    this.heldFirstTurn = undefined;
    this.accountProbe?.cancel('the session ended before accountInfo() answered');
    this.inputQueue.end();
    try {
      this.rawQuery.close();
    } catch {
      // Best-effort; see this method's own doc comment.
    }
    // Every steered message whose fate the CLI never reported will not run now. Reported before the
    // turn's own end, so a consumer sees each message settled while the turn it went to is still open.
    for (const message of this.steered.values()) {
      if (message.state === 'pending') {
        message.state = 'dropped';
        sink.push({ type: 'user_message_dropped', clientMessageId: message.clientMessageId, reason: 'session_closed' });
      }
    }
    this.followUp = undefined;
    const open = this.turns.close();
    if (open !== undefined) {
      sink.push({ type: 'turn_completed', turnId: open, outcome: 'failed', resultText: '', isError: true, stopReason: null });
    }
    sink.push({ type: 'session_closed', reason });
  }

  /**
   * Into the out-of-band buffer, marked as an event that must precede any provider message read after
   * it was produced. `pump()` drains the buffer before each read anyway; this mark matters only for
   * an event produced while a read was already waiting, which would otherwise come out after the
   * message that read returns. Not used for the permission broker's events: a hook call that runs
   * while a read waits belongs to an assistant message that read is about to return, and the
   * consumer must see that tool call before the request about it.
   */
  private pushEarly(event: ClaudeRuntimeEvent): void {
    this.earlyEvents.add(event);
    this.pendingPermissionEvents.push(event);
  }

  private readonly earlyEvents = new WeakSet<ClaudeRuntimeEvent>();

  /** Drains the out-of-band buffer up to and including its last early event, keeping its order. */
  private drainEarlyEvents(sink: ClaudeRuntimeEvent[]): void {
    let last = -1;
    this.pendingPermissionEvents.forEach((event, index) => {
      if (this.earlyEvents.has(event)) {
        last = index;
      }
    });
    if (last >= 0) {
      sink.push(...this.pendingPermissionEvents.splice(0, last + 1));
    }
  }

  private drainPendingPermissionEvents(sink: ClaudeRuntimeEvent[]): void {
    if (this.pendingPermissionEvents.length > 0) {
      sink.push(...this.pendingPermissionEvents.splice(0));
    }
  }

  private translateOne(message: SDKMessage): ClaudeRuntimeEvent[] {
    const events = this.translateFrame(message);
    // Whatever ended the follow-up turn (a result, an idle, a drop), its bookkeeping ends with it.
    if (this.followUp !== undefined && this.followUp.turnId !== this.currentTurnId) {
      this.followUp = undefined;
    }
    // A turn that ended without a result (an idle owed nothing, its own message dropped with nothing
    // running) leaves its steered messages as held as a result would: the CLI still runs or drops each.
    // Their turn is reserved now, as at a result, so a SendTurn is refused meanwhile; otherwise the
    // steered message's answer would end the SendTurn's turn.
    if (!this.turnInProgress && this.pendingSteers().length > 0 && events.some((event) => event.type === 'turn_completed')) {
      events.push(this.openFollowUpTurn());
    }
    return events;
  }

  private log(step: TrackerStep): void {
    for (const line of step.log) {
      this.onDiagnostic(line);
    }
  }

  /**
   * A result: the turn tracker decides which turn, if any, it ends (see `TurnTracker.result`); that turn
   * is completed with what the result says.
   */
  private translateResult(message: Extract<SDKMessage, { type: 'result' }>, facts: ResultFacts): ClaudeRuntimeEvent[] {
    // A result that names a steered message whose start was never reported read it all the same: it was
    // delivered into the turn this result ends, and no follow-up turn waits for it.
    const events: ClaudeRuntimeEvent[] = [];
    for (const uuid of facts.names) {
      const steer = this.steered.get(uuid);
      if (steer?.state === 'pending' && this.turnInProgress) {
        events.push(...this.deliver(steer));
        this.turns.lifecycle(uuid, 'started');
      }
    }
    const step = this.turns.result(facts, { lifecycleReported: this.lifecycleReported });
    this.log(step);
    events.push(...step.before);
    if (step.closes !== undefined) {
      const outcome = mapTerminalReason(message);
      // `result` (the final assistant text) only exists on the SDK's `SDKResultSuccess` variant --
      // `SDKResultError` has no such field, so an error-subtype result surfaces as empty text
      // rather than widening this field's type or guessing at error-string content.
      const resultText = message.subtype === 'success' ? message.result : '';
      // Everything else the result message says about how the turn ended (subtype, terminal reason,
      // API error status, errors, structured output) rides along unmapped -- see resultDetail().
      if (this.settingsMayHaveChanged) {
        this.settingsMayHaveChanged = false;
        this.refreshEffort();
      }
      events.push({
        type: 'turn_completed',
        turnId: step.closes,
        outcome,
        resultText,
        isError: message.is_error,
        stopReason: message.stop_reason,
        ...resultDetail(message),
        ...(facts.originKind === undefined ? {} : { originKind: facts.originKind }),
        ...(facts.numTurns === undefined ? {} : { numTurns: facts.numTurns }),
      });
      // A steered message whose fate is still open when its turn's result arrives was not folded into
      // that turn (a folded one reports `started` before the result), so the CLI holds it and will
      // either run it as a turn of its own or report it cancelled, discarded or refused -- and a
      // drop closes this turn again (see `drop`). The turn is opened now, before the CLI's next
      // message, so everything it produces lands on a turn the consumer was told about, and so a
      // SendTurn cannot be accepted meanwhile: the CLI would run the steered message first, and the
      // SendTurn's turn would end with the steered message's answer. The result's
      // `queued_turn_count` is not consulted: a steer that reached the CLI just after it built the
      // result is not counted there, and an interrupted turn's result may not count at all.
      if (!this.turnInProgress && this.pendingSteers().length > 0) {
        events.push(this.openFollowUpTurn());
      }
    }
    events.push(...step.after);
    return events;
  }

  private readonly scheduleLedger = new ScheduleLedger();

  private translateFrame(message: SDKMessage): ClaudeRuntimeEvent[] {
    let frame = turnFrameOf(message);
    const raw = message as unknown as Record<string, unknown>;
    const child = hasParent(raw);
    // A child's control frames describe its own execution. They cannot settle sent messages or
    // change the main thread's lifecycle, schedule facts or idle accounting.
    if (child && message.type !== 'assistant' && message.type !== 'user' && message.type !== 'stream_event') return [];
    let dropped = this.scheduleLedger.observe(raw);
    if ((raw.wakeup_source !== undefined && typeof raw.wakeup_source !== 'string') ||
        (raw.scheduled_for !== undefined && (typeof raw.scheduled_for !== 'number' || !Number.isFinite(raw.scheduled_for)))) dropped++;
    if (!child && ((raw.type === 'command_lifecycle' && raw.state === 'started' && typeof raw.wakeup_source === 'string') ||
        raw.type === 'scheduled_task_fire' || raw.subtype === 'scheduled_task_fire')) {
      frame = { kind: 'scheduled', cause: this.scheduleLedger.fire(raw) };
    }
    if (frame.kind === 'result' && raw.origin !== null && typeof raw.origin === 'object') {
      const origin = raw.origin as Record<string, unknown>;
      if (typeof origin.name === 'string') frame.peerName = origin.name;
      if (typeof origin.body === 'string') frame.peerBody = origin.body;
      if (origin.kind === 'peer' && ((origin.name !== undefined && typeof origin.name !== 'string') ||
          (origin.body !== undefined && typeof origin.body !== 'string'))) dropped++;
    }
    if (dropped > 0) this.onDiagnostic(`dropped ${dropped} malformed cause entries`);
    if (message.type === 'result' && frame.kind === 'result') {
      if (this.partialStreaming) this.apiRequestProgress.read(raw);
      const open = this.currentTurnId;
      const context = this.contextUsage.fromResult(raw);
      const completed = this.translateResult(message, frame);
      if (context === undefined) return completed;
      // Just ahead of the TurnCompleted the result produces (after any TurnStarted the tracker opened for
      // it), on that turn, so a host has the gauge when the turn completes. A result that completes no
      // turn reports on the turn still open after it; with none open, nothing is sent and the next
      // request reports instead.
      const at = completed.findIndex((event) => event.type === 'turn_completed');
      const closed = completed[at];
      const turnId = closed?.type === 'turn_completed' ? closed.turnId : this.turnInProgress ? this.currentTurnId ?? open : undefined;
      if (turnId === undefined) return completed;
      this.contextUsage.sent(context);
      const event: ClaudeRuntimeEvent = { type: 'context_usage', turnId, ...context };
      return at === -1 ? [...completed, event] : [...completed.slice(0, at), event, ...completed.slice(at)];
    }
    const lifecycle = child ? undefined : this.lifecycleFrame(message);
    if (lifecycle !== undefined) {
      return lifecycle;
    }
    if (message.type === 'system' && message.subtype === 'init') {
      // The latest report wins: a CLI that stops listing the capability stops accepting steers.
      const capabilities = (message as { capabilities?: unknown }).capabilities;
      this.lifecycleReported = Array.isArray(capabilities) && capabilities.includes(CLI_MESSAGE_LIFECYCLE_CAPABILITY);
    }
    if (frame.kind === 'session_state') {
      // Read for the turn rules only. The CLI sends these because this session asked it to
      // (`CLAUDE_CODE_EMIT_SESSION_STATE_EVENTS`), and nothing about them is forwarded.
      const step = this.turns.sessionState(frame.state);
      this.log(step);
      return [...step.before, ...step.after];
    }
    // A turn the CLI starts by itself opens here, ahead of the frame that showed it (and a cycle the CLI
    // runs ahead of a client turn's message is announced here), so the frame's own events land on it.
    const step = this.turns.frame(frame, { lifecycleReported: this.lifecycleReported });
    this.log(step);
    if (message.type === 'system' && (message as { subtype?: unknown }).subtype === 'commands_changed') {
      const commands = slashCommandsOf((message as { commands?: unknown }).commands);
      if (commands !== undefined) {
        this.commandsChangedSeen = true;
        return [...step.before, { type: 'commands_updated', commands, source: 'changed' }, ...step.after];
      }
    }
    // Each stream (the main thread's, and each parent call's) has its own message id and its own
    // record of having streamed, so one stream's id can never suppress or label another's text.
    const streamKey = child ? `child:${raw.parent_tool_use_id}` : '';
    if (message.type === 'stream_event') {
      const stream = message as { event?: { type?: unknown; message?: { id?: unknown } } };
      if (stream.event?.type === 'message_start') {
        if (streamKey === '') this.mainStreamTurnId = this.currentTurnId;
        // A new message has streamed nothing yet. Text an earlier, abandoned message streamed must
        // not suppress this one's complete text when it arrives without deltas of its own.
        if (child) this.childStreamed.delete(streamKey);
        else this.streamedSinceLastAssistant = false;
        // Block indexes count from 0 in every message, so the last message's must not carry over.
        this.streamTextBlockIndexes.delete(streamKey);
        const id = stream.event.message?.id;
        if (typeof id === 'string' && id !== '') {
          this.streamMessageIds.set(streamKey, id);
        } else {
          // A message_start without a usable id must not leave the PREVIOUS message's id on this
          // one's deltas -- that would glue two replies together, the very thing the id prevents.
          this.streamMessageIds.delete(streamKey);
        }
      }
    }
    const ctx: TranslationContext = {
      backgroundTasks: this.backgroundTasks,
      onDiagnostic: this.onDiagnostic,
      currentTurnId: child ? this.parentTurns.get(raw.parent_tool_use_id as string) ?? this.currentTurnId ?? '' : this.currentTurnId,
      partialStreaming: this.partialStreaming,
      streamedSinceLastAssistant: child ? this.childStreamed.has(streamKey) : this.mainStreamTurnId === this.currentTurnId && this.streamedSinceLastAssistant,
      streamMessageId: this.streamMessageIds.get(streamKey),
      streamTextBlockIndex: this.streamTextBlockIndexes.get(streamKey),
      // Only when true, so a session that did not opt in builds exactly the context it always did.
      ...(this.permissionDeniedEvents ? { permissionDeniedEvents: true } : {}),
    };
    const events = translateMessage(message, ctx);
    if (!child && this.partialStreaming) {
      // After the frame's own events: a `requesting` status still reaches the host as the notice it was.
      // Only a partially streaming session produces stream events; without them REQUESTING would never
      // be followed by RESPONDING, so no progress frame is read at all unless partial streaming is on.
      const progress = this.apiRequestProgress.read(raw);
      if (progress !== undefined) events.push({ type: 'api_request_progress', turnId: this.currentTurnId ?? '', ...progress });
    }
    if (!child) {
      // A request's usage arrives on its response's message_start (partial streaming; also when the
      // response is interrupted before its first complete block) and on each complete assistant message.
      const stream = message.type === 'stream_event' ? (raw.event as { type?: unknown; message?: unknown } | undefined) : undefined;
      const context = message.type === 'assistant' ? this.contextUsage.fromMessage(raw.message)
        : stream?.type === 'message_start' ? this.contextUsage.fromMessage(stream.message)
        : message.type === 'system' && raw.subtype === 'compact_boundary' ? this.contextUsage.fromCompaction(raw)
        : undefined;
      if (context !== undefined && this.currentTurnId !== undefined) {
        this.contextUsage.sent(context);
        events.push({ type: 'context_usage', turnId: this.currentTurnId, ...context });
      }
    }
    if (!child && message.type === 'system' && raw.subtype === 'status' && typeof raw.permissionMode === 'string' && raw.permissionMode !== '') {
      this.cliModeEvidence.fromReport(raw.permissionMode);
      if (raw.permissionMode !== this.lastCliMode) {
        this.lastCliMode = raw.permissionMode;
        events.push({ type: 'cli_mode_reported', permissionMode: raw.permissionMode });
      }
    }
    for (const event of events) {
      if (event.type === 'conversation_reset') {
        this.resetConversationId = event.newConversationId;
        this.contextUsage.reset();
      }
      if (event.type === 'session_ready') {
        this.lastCliMode = event.permissionMode;
        this.cliModeEvidence.fromReport(event.permissionMode);
        if (event.effort !== undefined) this.lastEffort = event.effort;
      }
      if (event.type === 'session_ready' && this.resetConversationId !== undefined) {
        if (event.providerSessionId !== this.resetConversationId) this.onDiagnostic('conversation reset id differs from the next init session id');
        this.resetConversationId = undefined;
      }
      if (event.type === 'tool_call_started' && (event.name === 'Agent' || event.name === 'Task') && !this.parentTurns.has(event.toolUseId)) {
        this.parentTurns.set(event.toolUseId, event.turnId);
        if (this.parentTurns.size > 1024) this.parentTurns.delete(this.parentTurns.keys().next().value!);
      }
    }
    if (message.type === 'stream_event' && events.some((event) => event.type === 'text_delta')) {
      const index = (message as { event?: { index?: unknown } }).event?.index;
      {
        // Deleted first so the entry moves to the end: the bound evicts the stream silent longest, never one
        // mid-message (an evicted entry would make its next delta claim a block start and split a block).
        // Text without a numeric index is recorded as null, so the next indexed delta claims no start.
        this.streamTextBlockIndexes.delete(streamKey);
        this.streamTextBlockIndexes.set(streamKey, typeof index === 'number' ? index : null);
        if (this.streamTextBlockIndexes.size > 1024) this.streamTextBlockIndexes.delete(this.streamTextBlockIndexes.keys().next().value!);
      }
    }
    // Each stream arms and consumes only its own suppression flag. Child messages can interleave
    // between the main stream's deltas and its complete message without changing whether that text
    // was delivered, and the other way round.
    if (child) {
      if (message.type === 'stream_event') {
        if (events.some((event) => event.type === 'text_delta' || event.type === 'thinking_delta')) {
          this.childStreamed.delete(streamKey);
          this.childStreamed.add(streamKey);
          if (this.childStreamed.size > 1024) this.childStreamed.delete(this.childStreamed.values().next().value!);
        }
      } else if (message.type === 'assistant') {
        this.childStreamed.delete(streamKey);
      }
    } else {
      if (message.type === 'stream_event') {
        if (events.some((event) => event.type === 'text_delta' || event.type === 'thinking_delta')) {
          this.streamedSinceLastAssistant = true;
        }
      } else if (message.type === 'assistant') {
        this.streamedSinceLastAssistant = false;
      }
    }
    // `session_ready` is the ONLY place a provider session id ever enters this stream, so it is the
    // only place an attachment can be confirmed. It arrives at the start of a turn rather than at
    // session construction, which is why a successful resume cannot be reported any sooner than
    // this -- see the ResumeStatus doc comment.
    const ready = events.find((event) => event.type === 'session_ready');
    if (ready !== undefined && ready.type === 'session_ready') {
      if (this.accountProbe !== undefined) {
        // A session that holds its first turn has the answer by now: the provider only sends
        // system/init once it has a turn's message. A session that does not hold reports the
        // answer if it is in (later turns' inits will carry it if not); the fallback covers an
        // init that arrives without one, and says so rather than leaving the field out.
        ready.accountIdentity = this.settledAccountIdentity ?? { status: 'unavailable', error: 'accountInfo() had not answered when system/init arrived' };
      }
      if (ready.effort === undefined && this.lastEffort !== undefined && this.lastEffort !== '') {
        ready.effort = this.lastEffort;
      }
      if (this.effectiveToolOptions !== undefined) {
        // A fresh copy per event: each one goes to its own consumers, none of which may change what
        // the next one reports.
        const { disallowedTools, tools } = this.effectiveToolOptions;
        ready.effectiveToolOptions = { disallowedTools: [...disallowedTools], ...(tools === undefined ? {} : { tools: [...tools] }) };
      }
      if (this.effectiveSessionOptions !== undefined) {
        ready.effectiveSessionOptions = {
          settingSources: [...this.effectiveSessionOptions.settingSources],
          configuration: this.effectiveSessionOptions.configuration,
        };
      }
      if (this.permittedInitTools !== undefined) {
        // Every session_ready, not only the first: the CLI re-sends system/init at each turn.
        this.toolPolicyViolation ??= initToolViolation(ready.initFingerprint, this.permittedInitTools, this.requiredInitTools, this.expectedMcpServers) ?? undefined;
      }
      const attached: ClaudeRuntimeEvent[] = [];
      this.emitResumeOutcome(attached, 'attached', { attachedProviderSessionId: ready.providerSessionId });
      // Ahead of session_ready, so a consumer folding these in order knows what it is looking at
      // before it is handed the id.
      return [...step.before, ...attached, ...events, ...step.after];
    }
    return [...step.before, ...events, ...step.after];
  }

  /** Global Constraint: one active turn per session -- rejects rather than queuing or silently
   * dropping a second concurrent send. Also rejects on an already-terminated session with a
   * distinct error, rather than letting the call silently succeed into a dead input queue that
   * nothing will ever read: without this check, `turnInProgress` would latch `true` forever
   * (nothing terminated will ever produce the `result` message that normally clears it), so a
   * *second* `sendTurn()` call would then throw the "already in progress" error -- true, but
   * misleading about why. */
  sendTurn(text: string, options?: SendTurnOptions): { turnId: string } {
    // `clientMessageId` is named back by `user_message_delivered` / `user_message_dropped` when the CLI
    // ran a cycle of its own before taking this message in.
    if (this.terminal) {
      throw new Error('session is closed');
    }
    // A turn the CLI started by itself counts: the message would otherwise wait in the CLI's queue
    // while this session labelled the CLI's own output with the new turn.
    if (this.turnInProgress) {
      throw new Error('a turn is already in progress on this session');
    }
    if (text.trimStart().startsWith('/')) this.settingsMayHaveChanged = true;
    const uuid = randomUUID();
    this.sentUuids.add(uuid);
    if (this.sentUuids.size > 256) {
      this.sentUuids.delete(this.sentUuids.values().next().value!);
    }
    this.turns.pushed(uuid);
    const started = this.turns.openClient(uuid, options?.clientMessageId);
    const turnId = started.turnId;
    const userMessage: SDKUserMessage = {
      type: 'user',
      uuid,
      message: { role: 'user', content: userContent(text, options?.content ?? []) },
      parent_tool_use_id: null,
      ...(options?.typedByPerson === true ? { origin: { kind: 'human' as const } } : {}),
    };
    if (this.holdFirstTurnForAccount && this.accountProbe !== undefined && this.settledAccountIdentity === undefined) {
      // Held, not sent: the provider sees no input -- and so spends nothing -- until the session
      // knows which account it is running as (consumer spec §6.3 P2). Only a completion-shaped
      // session gets here (see holdsFirstTurnForAccount), and only ever for its first turn: once
      // the probe has settled, this branch is never taken again. sendTurn itself stays synchronous.
      this.heldFirstTurn = { turnId };
      void this.accountProbe.identity.then(() => {
        if (this.heldFirstTurn?.turnId !== turnId || this.terminal) {
          return;
        }
        this.heldFirstTurn = undefined;
        this.inputQueue.push(userMessage);
      });
    } else {
      this.inputQueue.push(userMessage);
    }
    // Into the out-of-band buffer, NOT straight into `this.events` -- see that field's own doc for
    // why the original reasoning ("a synchronous call's own caller already knows about its own
    // event") stopped being true. `pump()` drains this buffer into its own return value, and into
    // `this.events` from there, so `turn_started` now reaches every consumer rather than only
    // whoever called `sendTurn`.
    this.pushEarly(started);
    return { turnId };
  }

  /**
   * Adds a user message to the turn that is running now, the way the CLI's own composer does when the
   * user types while Claude works: the message goes to the CLI at once, with priority `next`, and the
   * CLI decides when it reaches the model. After the current tool batch it is folded into the running
   * turn; when no tool boundary comes (a plain-text answer), or the turn is interrupted, it runs as a
   * turn of its own right after this one. Which of the two happened, and when, is reported by
   * `user_message_delivered` (or `user_message_dropped`), read from the CLI's `command_lifecycle`
   * frames; a turn of its own is opened with a `turn_started` like any other.
   *
   * Interrupting does not withdraw a steered message the CLI still holds: like Esc in the CLI's own
   * terminal, the interrupt stops the running turn and the held message then runs as a turn of its
   * own. Nothing here withdraws one. The SDK's runtime has `cancelAsyncMessage(uuid)` and an
   * `interrupt({ cancelQueued: true })` option, but its public `Query` type declares neither, so they
   * are left for a later change.
   *
   * `expectedTurnId` must name the running turn: a caller that meant a turn which has since ended gets
   * `turn_mismatch` rather than a message in a turn it did not choose. Returns the turn it was steered
   * into. Synchronous like `sendTurn`, and never changes `turnInProgress` itself.
   */
  steerTurn(expectedTurnId: string, clientMessageId: string, text: string, options?: SteerTurnOptions): { turnId: string } {
    if (this.terminal) {
      throw new SteerError('closed', 'session is closed');
    }
    if (clientMessageId === '') {
      throw new SteerError('invalid', 'a steered message needs a client_message_id', 'steer_client_message_id_missing');
    }
    if (expectedTurnId === '') {
      throw new SteerError('invalid', 'a steered message needs the expected_turn_id of the turn it is meant for', 'steer_expected_turn_id_missing');
    }
    if (text.trim() === '') {
      throw new SteerError('invalid', 'a steered message needs text that is not only whitespace', 'steer_text_empty');
    }
    if (this.steeredClientIds.has(clientMessageId)) {
      throw new SteerError('invalid', `client_message_id ${clientMessageId} was already steered on this session`, 'steer_client_message_id_reused');
    }
    if (!this.turnInProgress || this.currentTurnId === undefined) {
      throw new SteerError('no_active_turn', 'no turn is running on this session; send the message as a turn of its own');
    }
    if (this.currentTurnId !== expectedTurnId) {
      throw new SteerError('turn_mismatch', `turn ${expectedTurnId} is not the running turn (${this.currentTurnId} is)`);
    }
    if (this.heldFirstTurn !== undefined) {
      throw new SteerError('unavailable', 'the first turn is still held until the account is known, so it cannot take a second message yet', 'first_turn_held');
    }
    if (!this.lifecycleReported) {
      throw new SteerError(
        'unavailable',
        `this session's CLI has not reported ${CLI_MESSAGE_LIFECYCLE_CAPABILITY} in a system/init, so nothing would say whether a steered message ran; hold it until the turn ends`,
        'cli_lifecycle_not_reported',
      );
    }
    if (text.trimStart().startsWith('/')) this.settingsMayHaveChanged = true;
    const turnId = this.currentTurnId;
    // The session's own uuid, not the client's id: the CLI keys lifecycle frames, interrupt receipts
    // and its transcript by it, and the client's id has no format the CLI promises to keep.
    const uuid = randomUUID();
    this.steeredClientIds.add(clientMessageId);
    this.steered.set(uuid, { clientMessageId, steeredInto: turnId, state: 'pending' });
    this.turns.pushed(uuid);
    // Into a follow-up turn the CLI has not begun, the message is one of the ones that turn waits for.
    this.turns.addOwn(uuid);
    this.inputQueue.push({
      type: 'user',
      message: { role: 'user', content: text },
      parent_tool_use_id: null,
      uuid,
      priority: 'next',
      ...(options?.typedByPerson === true ? { origin: { kind: 'human' as const } } : {}),
    });
    return { turnId };
  }

  private pendingSteers(): SteeredMessage[] {
    return [...this.steered.values()].filter((steer) => steer.state === 'pending');
  }

  /** Opens the turn steered messages will run in once the turn they were steered into has ended. */
  private openFollowUpTurn(): ClaudeRuntimeEvent {
    const pending = [...this.steered.entries()].filter(([, steer]) => steer.state === 'pending').map(([uuid]) => uuid);
    const started = this.turns.openFollowUp(pending);
    this.followUp = { turnId: started.turnId, delivered: 0 };
    return started;
  }

  /**
   * The events for one `command_lifecycle` frame naming a sent or steered message, or `undefined` when the
   * message is not such a frame (it then goes through the normal translation, which reports any other
   * lifecycle frame as the notice it always was).
   *
   * Only the first of `started` or `completed` (the CLI marks a batch started, then settles it) and the
   * three drop states decide anything; `queued`, unknown states and any frame after the message's fate
   * is known are swallowed. A message that already reached the model stays delivered when its turn is
   * later cancelled: the model saw it.
   */
  private lifecycleFrame(message: SDKMessage): ClaudeRuntimeEvent[] | undefined {
    const raw = message as unknown as { type?: unknown; command_uuid?: unknown; state?: unknown };
    if (raw.type !== 'command_lifecycle' || typeof raw.command_uuid !== 'string') {
      return undefined;
    }
    const uuid = raw.command_uuid;
    const state = typeof raw.state === 'string' ? raw.state : '';
    if (this.sentUuids.has(uuid)) {
      // A sent message's fate decides its turn (see `TurnTracker.lifecycle`); the frame itself is not
      // forwarded.
      const step = this.turns.lifecycle(uuid, state);
      return [...step.before, ...step.after];
    }
    const steer = this.steered.get(uuid);
    if (steer === undefined) {
      return undefined;
    }
    if (steer.state === 'pending' && (state === 'started' || state === 'completed')) {
      // First, so a follow-up turn this opens counts the message as its own before it is marked started.
      const events = this.deliver(steer);
      this.turns.lifecycle(uuid, state);
      return events;
    }
    this.turns.lifecycle(uuid, state);
    if (steer.state === 'pending' && DROP_STATES.has(state)) {
      return this.drop(steer, state as SteerDropReason);
    }
    return [];
  }

  private deliver(steer: SteeredMessage): ClaudeRuntimeEvent[] {
    const events: ClaudeRuntimeEvent[] = [];
    if (!this.turnInProgress || this.currentTurnId === undefined) {
      // The CLI began a turn for it without a result having said one would follow: open it now, so
      // what it produces still lands on a turn.
      events.push(this.openFollowUpTurn());
    }
    const turnId = this.currentTurnId!;
    // A follow-up turn nothing has started yet is not running in the CLI: a message steered into it
    // starts it, as a turn of its own, like the messages it was opened for.
    const unstartedFollowUp = this.followUp !== undefined && this.followUp.turnId === turnId && this.followUp.delivered === 0;
    const intoRunningTurn = turnId === steer.steeredInto && !unstartedFollowUp;
    if (this.followUp !== undefined && this.followUp.turnId === turnId) {
      this.followUp.delivered += 1;
    }
    steer.state = 'delivered';
    events.push({ type: 'user_message_delivered', clientMessageId: steer.clientMessageId, turnId, intoRunningTurn });
    return events;
  }

  private drop(steer: SteeredMessage, reason: SteerDropReason): ClaudeRuntimeEvent[] {
    steer.state = 'dropped';
    const events: ClaudeRuntimeEvent[] = [{ type: 'user_message_dropped', clientMessageId: steer.clientMessageId, reason }];
    // A turn opened only for messages that will now never run would never get a result from the CLI
    // and would refuse every later sendTurn. When nothing it was opened for is left, it ends here, in
    // the shape of a turn that was stopped before it produced anything.
    // While the CLI is running a cycle of its own inside the turn, that cycle's result ends it instead.
    const followUp = this.followUp;
    if (
      followUp !== undefined &&
      followUp.turnId === this.currentTurnId &&
      followUp.delivered === 0 &&
      this.pendingSteers().length === 0 &&
      this.turns.open?.cycleRunning !== true
    ) {
      this.followUp = undefined;
      this.turns.close();
      events.push({ type: 'turn_completed', turnId: followUp.turnId, outcome: 'interrupted', resultText: '', isError: false, stopReason: null });
    }
    return events;
  }

  /** Answers one pending request; see `PermissionBroker.resolve`, including what `defer` does and
   * when it throws `PermissionAnswerError`. */
  resolvePermission(permissionId: string, decision: PermissionAnswer): boolean {
    return this.permissionBroker.resolve(permissionId, decision);
  }

  /**
   * Changes this live session's permission mode: the CLI's own mode (`Query.setPermissionMode`, a
   * `set_permission_mode` control request) and this session's PreToolUse gate together. Resolves once
   * the CLI acknowledged, with the provider-level mode now in force; a `permission_mode_changed`
   * event (and, entering a floored bypass, the same `bypass_default_deny_applied` notice creation
   * emits) goes out through `pump()` for every other watcher.
   *
   * What a switch can and cannot change:
   * - Into `bypass` from a gated mode: the CLI goes to `bypassPermissions` (possible because a gated
   *   session is launched with `allowDangerouslySkipPermissions`), and the gate abstains. The tool
   *   policy is static and stays; the conservative floor is applied by the gate when the policy stated
   *   no restriction -- see `gateDecision`.
   * - Out of `bypass` into a gated mode: only for a session CREATED gated. A session created under
   *   `bypass` has no PreToolUse hook -- hooks go to the CLI once, at `initialize` -- so there is
   *   nothing that could ask anyone, and the CLI in `default` would silently refuse whatever it
   *   classifies as needing a grant. Refused (`PermissionModeError` kind `refused`) rather than
   *   produced.
   * - Ordering, towards the safe side in both directions: leaving bypass, the gate starts asking
   *   BEFORE the CLI is told; entering it, the gate stops asking only AFTER the CLI acknowledged. A
   *   CLI refusal restores the gate as it was.
   * - Pending permission requests are left pending.
   * - A session created with `cliPermissionMode: 'auto'` refuses every switch (kind `refused`), before
   *   the CLI is asked. The refusal is this kernel's, not the CLI's (CLI 2.1.311 accepts `plan` and
   *   `auto` on such a session): its CLI runs `auto`, and no host mode maps back to it, so switching to a
   *   gated mode would put the CLI in `default` and silently drop the mode the host created the session
   *   in, and the CLI's own `auto` -> `bypassPermissions` transition is unmeasured. A host that wants
   *   another mode creates another session.
   * - A plan session (one that offers plan mode) refuses every switch too (kind `refused`): its mode
   *   moves only into and out of plan, through `setPlanning`, and back to the mode it was created in.
   */
  setPermissionMode(mode: ClaudeHostPolicy['permissions']): Promise<{ permissionMode: string; bypassDefaultDenyApplied: boolean }> {
    const run = () => this.applyPermissionMode(mode);
    const result = this.permissionModeChain.then(run, run);
    this.permissionModeChain = result.catch(() => undefined);
    return result;
  }

  private async applyPermissionMode(mode: ClaudeHostPolicy['permissions']): Promise<{ permissionMode: string; bypassDefaultDenyApplied: boolean }> {
    if (this.terminal) {
      throw new PermissionModeError('closed', 'session is closed');
    }
    if (this.planOffered) {
      throw new PermissionModeError('refused', 'this session uses planning; its permission mode is not switchable', 'plan_session');
    }
    const sw = this.permissionSwitch;
    if (sw === undefined) {
      throw new PermissionModeError('refused', 'this session was built without a switchable permission gate');
    }
    if (sw.policy.cliPermissionMode === 'auto') {
      throw new PermissionModeError(
        'refused',
        `this session was created with cli_permission_mode auto, so its CLI runs in auto and no permission-mode switch maps back to it: switching to ${mode} would silently drop auto. Create a new session for a different mode.`,
      );
    }
    const createdUnderBypass = sw.policy.permissions === 'bypass';
    if (!createdUnderBypass && mode === 'bypass' && sw.policy.permissionModeSwitchable !== true) {
      throw new PermissionModeError(
        'refused',
        'this session was not created with permission_mode_switchable, so its CLI was not launched with --allow-dangerously-skip-permissions and would refuse bypass. Create the session with ClaudeHostPolicy.permission_mode_switchable = true to switch it to bypass (as root that also needs IS_SANDBOX=1).',
      );
    }
    if (createdUnderBypass && mode !== 'bypass') {
      throw new PermissionModeError(
        'refused',
        `this session was created under bypass, which installs no PreToolUse gate, so it cannot be switched to ${mode}: nothing could answer its permission requests. Create the session under a gated mode (interactive) and switch it to bypass instead.`,
      );
    }
    const providerMode = providerPermissionMode(mode);
    // The floor, by the one rule creation uses. For a session created under bypass it is already on
    // `disallowedTools` (and was announced at creation), so it is only REPORTED here, never re-announced.
    const floor = mode === 'bypass' && usesDefaultBypassDeny({ ...sw.policy, permissions: 'bypass' });
    const previous = { ...sw.state };
    // Ahead of the call: the CLI reports this move in a status frame too, and that one is the host's own.
    const cliModeBefore = this.lastCliMode;
    this.lastCliMode = providerMode;
    if (mode !== 'bypass') {
      sw.state.permissions = mode;
      sw.state.bypassFloor = false;
    }
    try {
      await this.rawQuery.setPermissionMode(providerMode);
    } catch (err) {
      Object.assign(sw.state, previous);
      this.lastCliMode = cliModeBefore;
      if (this.terminal) {
        throw new PermissionModeError('closed', 'session is closed');
      }
      throw new PermissionModeError('provider_refused', describeError(err));
    }
    if (this.terminal) {
      Object.assign(sw.state, previous);
      throw new PermissionModeError('closed', 'session is closed');
    }
    sw.state.permissions = mode;
    sw.state.bypassFloor = floor && !createdUnderBypass;
    if (sw.state.bypassFloor) {
      this.pendingPermissionEvents.push({
        type: 'provider_notice',
        kind: 'verdandi_policy',
        subtype: 'bypass_default_deny_applied',
        raw: { disallowedTools: [...CONSERVATIVE_BYPASS_DENY], appliedBy: 'permission_mode_switch' },
      });
    }
    this.pendingPermissionEvents.push({ type: 'permission_mode_changed', permissions: mode, permissionMode: providerMode, bypassDefaultDenyApplied: floor });
    return { permissionMode: providerMode, bypassDefaultDenyApplied: floor };
  }

  /**
   * Moves a plan session's CLI into plan mode (`enter`) or back out of it, to the mode the session was
   * created in, as the person's own choice. Resolves once the CLI acknowledged, with the mode it
   * acknowledged. Serialised with `setPermissionMode` on one chain.
   *
   * Nothing here says the move happened: the CLI reports it itself, in the status frame that follows
   * its acknowledgement, which the session passes on as `cli_mode_reported` like any move of its own.
   * So the session's last known mode is not set ahead of the CLI, the gate is not touched (the host's
   * policy does not change), and no `permission_mode_changed` goes out.
   *
   * Refused (`PlanningError` kind `refused`) before the CLI is asked, with a stable reason:
   * `planning_not_offered` (not a plan session), `planning_turn_running` (a turn is open, or held for
   * the account probe), `planning_interaction_pending` (a question or plan is waiting for the person),
   * `planning_already` (entering while the CLI is in plan, or leaving while it is not). A CLI that
   * rejects the switch is `provider_refused` with its own words and nothing changed; one that does not
   * answer within `PLANNING_SWITCH_TIMEOUT_MS` is `timed_out`, and may still switch.
   */
  setPlanning(enter: boolean): Promise<{ permissionMode: string }> {
    const run = () => this.applyPlanning(enter);
    const result = this.permissionModeChain.then(run, run);
    this.permissionModeChain = result.catch(() => undefined);
    return result;
  }

  private async applyPlanning(enter: boolean): Promise<{ permissionMode: string }> {
    if (this.terminal) {
      throw new PlanningError('closed', 'session is closed');
    }
    const created = this.permissionSwitch?.policy;
    if (!this.planOffered || created === undefined) {
      throw new PlanningError('refused', 'planning_not_offered', 'this session does not offer plan mode');
    }
    if (this.turnInProgress || this.heldFirstTurn !== undefined) {
      throw new PlanningError('refused', 'planning_turn_running', 'a turn is running; plan mode can be entered or left once it ends');
    }
    if ((this.interactionPort?.pending().length ?? 0) > 0) {
      throw new PlanningError('refused', 'planning_interaction_pending', 'a question or plan is waiting for an answer');
    }
    // By the CLI's reports, with a switch it acknowledged ahead of its report of it: a leave queued
    // behind an enter is judged by the enter, whose status frame may not have been read yet.
    const inPlan = this.cliModeEvidence.current() === 'plan';
    if (enter === inPlan) {
      throw new PlanningError('refused', 'planning_already', enter ? 'the CLI is already in plan mode' : 'the CLI is not in plan mode');
    }
    const target: SdkPermissionMode = enter ? 'plan' : providerPermissionMode(created.permissions, created.cliPermissionMode);
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        this.rawQuery.setPermissionMode(target),
        this.ended.then(() => {
          throw new PlanningError('closed', 'session is closed');
        }),
        new Promise<never>((_, reject) => {
          timer = setTimeout(
            () => reject(new PlanningError('timed_out', 'the CLI has not acknowledged the switch: it may still happen')),
            PLANNING_SWITCH_TIMEOUT_MS,
          );
          (timer as { unref?: () => void }).unref?.();
        }),
      ]);
    } catch (err) {
      if (err instanceof PlanningError) throw err;
      if (this.terminal) throw new PlanningError('closed', 'session is closed');
      throw new PlanningError('provider_refused', describeError(err));
    } finally {
      clearTimeout(timer);
    }
    if (this.terminal) {
      throw new PlanningError('closed', 'session is closed');
    }
    // Known, not reported: the report still comes from the CLI's own status frame.
    this.cliModeEvidence.fromAcknowledgement(target);
    return { permissionMode: target };
  }

  /** Global Constraint: fail closed -- an interrupted turn must never leave a pending permission
   * request of its own unresolved (a background task the interrupt leaves running keeps its own; see
   * the body), matching the neovibe Rust sibling's own identical
   * `AgentSession::interrupt()` behavior. `finally` (rather than a plain sequential `await` then
   * call) guarantees `failAllPending` runs even if `rawQuery.interrupt()` itself rejects --
   * otherwise a rejection there would skip the fail-close entirely, leaving pending permissions
   * unresolved forever. The rejection (if any) still propagates to this method's own caller after
   * that cleanup runs -- it is not swallowed, only guaranteed not to skip the fail-close side
   * effect. The session stays usable afterward (interrupt does not close it), so any surviving
   * `permission_resolved` events reach `eventLog()` normally via a later `pump()` call, the same
   * as any other out-of-band event this class produces. */
  async interrupt(): Promise<void> {
    const held = this.heldFirstTurn;
    if (held !== undefined) {
      // The turn never reached the provider -- its message is still held for the account probe --
      // so there is nothing there to interrupt. Drop the message and end the turn here, in the
      // shape a real interrupted turn ends in, so a caller waiting for turn_completed gets one.
      this.heldFirstTurn = undefined;
      this.turns.close();
      this.pushEarly({ type: 'turn_completed', turnId: held.turnId, outcome: 'interrupted', resultText: '', isError: false, stopReason: null });
      return;
    }
    // When the CLI was told this host stops tasks one at a time, its interrupt leaves background
    // agents and workflows running, and a call one of them is waiting on is still that task's: it
    // stays open for the host, and ends when the host answers it, the CLI withdraws it (the task is
    // stopped) or the session closes. A request from a subagent this session cannot place in a
    // running background task, and every main-thread request, is settled as before. A client tool call
    // is placed by the agent the PreToolUse hook named for its id, so one the session cannot place
    // (every call of a session with no hook, and an id the hook never saw) settles, and that agent
    // reads an error and may retry.
    const spares = this.interruptSparesBackgroundTasks ? (agentId: string) => this.backgroundTasks.runsInBackground(agentId) : undefined;
    // An open question or client tool call ends as interrupted before the CLI hears of the interrupt:
    // the CLI cancels what it is waiting on as part of interrupting, which would otherwise report it as
    // withdrawn by the CLI rather than interrupted by the person.
    this.interactionPort?.failAll('interrupted', spares);
    this.clientToolPort?.failAll('interrupted', spares);
    // The CLI's receipt (`still_queued`) is not needed: a steered message it still holds is pending
    // here, and the interrupted turn's result opens the turn it will run in (see translateOne).
    try {
      await this.rawQuery.interrupt();
    } finally {
      this.permissionBroker.failAllPending('cancelled_by_interrupt', spares);
      this.interactionPort?.failAll('interrupted', spares);
      // Again, for a call that arrived while the CLI took the interrupt in.
      this.clientToolPort?.failAll('interrupted', spares);
    }
  }

  /** Design doc §5.2: "清理可重复调用" (cleanup must be repeat-call-safe). Delegates entirely to
   * `terminate()`, whose own `this.terminal` latch is what actually makes a repeat call a safe
   * no-op now (rather than a dedicated guard here) -- unverified whether the real SDK's
   * `Query.close()` itself tolerates a repeat call, so this class still enforces idempotency
   * itself rather than assuming the SDK does, just via the one shared mechanism every termination
   * path now uses.
   *
   * `sink` is `pendingPermissionEvents` here, NOT `this.events` -- a whole-branch re-review
   * caught that pushing directly into `this.events` (this method's own previous behavior) left
   * `close()`'s own `session_closed` (and any synthesized `turn_completed`) reachable only via
   * `eventLog()`, never via a subsequent `pump()` call's return value, since `pump()`'s terminal
   * short-circuit returned `[]` unconditionally once `this.terminal` was set. A host that calls
   * `close()` and then polls `pump()` waiting for confirmation -- exactly the intended, expected
   * usage of this poll-only actor -- would spin to its own deadline. Routing through
   * `pendingPermissionEvents` instead means the very next `pump()` call's own top-of-call drain
   * (see that method's own comment) picks these events up and returns them, the same way it
   * already does for the permission broker's own out-of-band events. The tradeoff this accepts,
   * deliberately: `eventLog()` itself is not updated by `close()` synchronously anymore -- only
   * once some future `pump()` call drains the buffer. This mirrors how the `done`/catch
   * termination paths already behave (their terminal events were never visible in `eventLog()`
   * before the very `pump()` call that produced them either), and does not weaken the actual
   * safety property: `failAllPending()` above has already resolved every pending permission's
   * real promise by the time `close()` returns, regardless of when (or whether) that resolution
   * is ever separately observed through `eventLog()`. */
  close(): void {
    this.closed = true;
    this.terminate('closed_by_host', 'cancelled_by_session_close', this.pendingPermissionEvents);
  }

  eventLog(): readonly ClaudeRuntimeEvent[] {
    return this.events;
  }

  /** The route this session's structured questions and plans take to the host; `undefined` when it
   * offers neither. */
  interactions(): InteractionPort | undefined {
    return this.interactionPort;
  }

  /** The calls to the tools this session's host declared; `undefined` when it declared none. */
  clientTools(): ClientToolPort | undefined {
    return this.clientToolPort;
  }

  /** Reads what the CLI says it will use, and keeps the effort when this is still the latest read.
   * Never rejects: a read that fails or does not answer says nothing, leaves what was known, and
   * whoever changed something has its change regardless. */
  private async readApplied(): Promise<AppliedSettings> {
    this.settingsRead += 1;
    const read = this.settingsRead;
    const applied = await this.askApplied();
    if (applied !== undefined && read === this.settingsRead) this.lastEffort = applied.effort;
    return applied ?? { model: '', effort: '' };
  }

  private async askApplied(): Promise<AppliedSettings | undefined> {
    if (typeof this.rawQuery.getSettings !== 'function') return undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const read = await Promise.race([
        this.rawQuery.getSettings(),
        new Promise<undefined>((resolve) => {
          timer = setTimeout(resolve, SETTINGS_READ_TIMEOUT_MS, undefined);
          timer.unref?.();
        }),
      ]);
      if (read === undefined) return undefined;
      const applied = read.applied;
      return { model: typeof applied?.model === 'string' ? applied.model : '', effort: typeof applied?.effort === 'string' ? applied.effort : '' };
    } catch {
      return undefined;
    } finally {
      clearTimeout(timer);
    }
  }

  private refreshEffort(): void {
    void this.readApplied();
  }

  /** `call`, bounded by the session's end and by `SETTINGS_CHANGE_TIMEOUT_MS`, in `SessionSettingsError`s.
   * The SDK puts no limit on a control request. */
  private async answered<T>(call: Promise<T>): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const closed = () => new SessionSettingsError('closed', 'session is closed');
    try {
      const value = await Promise.race([
        call,
        this.ended.then(() => {
          throw closed();
        }),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new SessionSettingsError('timed_out', 'the CLI has not answered: the change may still happen')), SETTINGS_CHANGE_TIMEOUT_MS);
          timer.unref?.();
        }),
      ]);
      if (this.terminal) throw closed();
      return value;
    } catch (err) {
      if (err instanceof SessionSettingsError) throw err;
      // The SDK rejects what is pending when the process goes, a moment before the pump sees it end.
      if (this.terminal || describeError(err).includes('Query closed')) throw closed();
      throw new SessionSettingsError('provider_refused', describeError(err));
    } finally {
      clearTimeout(timer);
    }
  }

  private changeSettings(change: () => Promise<void>): Promise<AppliedSettings> {
    const run = async (): Promise<AppliedSettings> => {
      if (this.terminal) throw new SessionSettingsError('closed', 'session is closed');
      await this.answered(change());
      const applied = await this.answered(this.readApplied());
      return applied;
    };
    const result = this.settingsChain.then(run, run);
    this.settingsChain = result.catch(() => undefined);
    return result;
  }

  /**
   * Changes the model of the running CLI: a control request, so it needs no turn and takes effect at
   * the session's next API request, also inside a running turn. The response being generated finishes
   * on the old model. A pending permission request stays pending. An id the CLI does not know rejects
   * and leaves the model alone. A model that cannot run `auto` moves the CLI to `default` at once,
   * reported as `cli_mode_reported`, and the CLI does not move back.
   */
  setModel(model: string): Promise<AppliedSettings> {
    if (model === '' || model.length > MODEL_ID_MAX_CHARS || /[\s\p{Cc}]/u.test(model)) {
      return Promise.reject(new SessionSettingsError('refused', 'a model id is one word of at most 256 characters'));
    }
    return this.changeSettings(async () => {
      await this.rawQuery.setModel(model);
      this.contextUsage.forgetWindows();
    });
  }

  /** The models the CLI offers, and what it says it will use. */
  async listModels(): Promise<{ models: ModelOption[]; applied: AppliedSettings }> {
    if (this.terminal) throw new SessionSettingsError('closed', 'session is closed');
    const raw: ModelInfo[] = await this.answered(this.rawQuery.supportedModels());
    return {
      models: raw.map((model) => ({
        value: model.value,
        resolvedModel: model.resolvedModel ?? '',
        displayName: model.displayName,
        description: model.description,
        supportsEffort: model.supportsEffort === true,
        supportedEffortLevels: [...(model.supportedEffortLevels ?? [])],
        supportsAutoMode: model.supportsAutoMode === true,
      })),
      applied: await this.answered(this.readApplied()),
    };
  }

  /**
   * Sets the session's effort, or with `''` goes back to what the settings say. Holds from the
   * session's next API request, also inside a running turn. A level is refused here, ahead of the CLI,
   * which takes any word and ignores what it does not know.
   */
  applyEffort(effort: string): Promise<AppliedSettings> {
    if (effort !== '' && !EFFORT_LEVELS.includes(effort)) {
      return Promise.reject(new SessionSettingsError('refused', 'an effort is one of low, medium, high, xhigh and max'));
    }
    return this.changeSettings(() => this.rawQuery.applyFlagSettings({ effortLevel: effort === '' ? null : (effort as EffortLevel) }));
  }

  /**
   * Stops one background task, a workflow included (its whole run: the CLI has no per-agent stop).
   * The CLI reports the end itself, as a `task_notification` with status `stopped`. A task this
   * session never saw rejects with `TaskNotFoundError`; one that has already ended, or whose session
   * has ended with its process, resolves at once without asking the CLI. A CLI that refuses because
   * the task ended while the request was on its way resolves too; any other refusal is passed on.
   */
  async stopTask(taskId: string): Promise<void> {
    const task = this.backgroundTasks.control(taskId);
    if (task === undefined) throw new TaskNotFoundError(taskId);
    if (task.ended || this.terminal) return;
    try {
      await this.rawQuery.stopTask(taskId);
    } catch (error) {
      if (this.backgroundTasks.control(taskId)?.ended === true || this.terminal) return;
      throw error;
    }
  }

  /**
   * The last `TASK_OUTPUT_TAIL_BYTES` of a shell's or a Monitor's output, or the `range` of it a
   * caller names, read from the file the CLI
   * named for that task in this session's own frames (see `BackgroundTasks.toolResult` and the path
   * rules in taskOutput.ts); the caller never supplies a path. A workflow or local agent has none and
   * is refused without looking for one. Refusals reject with `TaskOutputUnavailableError` and are
   * logged by rule name; file content never reaches the log.
   */
  async taskOutput(taskId: string, range?: OutputRange): Promise<TaskOutputResult> {
    const task = this.backgroundTasks.control(taskId);
    if (task === undefined) throw new TaskNotFoundError(taskId);
    if (task.kind === 'workflow' || task.kind === 'local_agent') throw new TaskOutputUnavailableError(taskId, 'task_kind_has_no_output');
    const path = this.backgroundTasks.outputPath(taskId);
    if (path === undefined) throw new TaskOutputUnavailableError(taskId, 'no_output_path');
    const read = await readOutput(path, range);
    if ('refused' in read) {
      this.onDiagnostic(`background task ${taskId}: output not read (${read.refused})`);
      throw new TaskOutputUnavailableError(taskId, read.refused);
    }
    return read;
  }
}

/** How each way a session's pending permissions end reads for the interactions that end with them. */
const INTERACTION_FAIL_CAUSE: Record<'cancelled_by_interrupt' | 'cancelled_by_session_close' | 'provider_failed', InteractionFailCause> = {
  cancelled_by_interrupt: 'interrupted',
  cancelled_by_session_close: 'session_closed',
  provider_failed: 'provider_failed',
};

/** What a poll gets when the provider has produced nothing yet. `pump()` must be non-blocking (mirrors the
 * Rust sibling's own documented deadlock history -- see neovibe's agent/MANUAL_VERIFICATION.md -- where a
 * blocking read hung for hours), so a poll with nothing queued returns at once instead of waiting for the
 * next real message. */
const TIMEOUT = Symbol('pump-timeout');

/**
 * Maps the real SDK's `SDKResultMessage` (sdk.d.ts:4770-4844) to this package's `TurnOutcome`.
 * Only `terminal_reason` values Task 3's own real-CLI verification (Step 4 below) actually
 * observed as limit-related map to `limit_reached`; every other non-`completed` reason this
 * package has not empirically confirmed maps conservatively to `failed`, never to `completed`,
 * even if its name suggests a benign stop -- see this function's own inline citations of what was
 * actually observed vs. inferred from the type's name alone.
 */
function mapTerminalReason(message: Extract<SDKMessage, { type: 'result' }>): TurnOutcome {
  const reason = (message as { terminal_reason?: string }).terminal_reason;
  if (reason === 'max_turns' || reason === 'blocking_limit' || reason === 'rapid_refill_breaker' || reason === 'budget_exhausted') {
    return 'limit_reached';
  }
  // 'aborted_streaming' / 'aborted_tools' are this SDK version's real terminal_reason for a turn
  // that was itself the target of Query.interrupt() -- confirmed empirically in Step 4's real
  // integration test below, not assumed from the name alone.
  if (reason === 'aborted_streaming' || reason === 'aborted_tools') {
    return 'interrupted';
  }
  if (reason === 'completed' || (reason === undefined && !message.is_error)) {
    return 'completed';
  }
  return 'failed';
}

/** What a session asked to resume. `fork` matters because forking legitimately yields a DIFFERENT
 * provider session id, so an equality check against the requested one is the wrong test for it. */
export type ResumeIntent = { providerSessionId: string; fork: boolean };

/** The exact phrase the Claude CLI uses when the requested session does not exist.
 *
 * A string match, and deliberately quarantined to this one constant rather than spread through the
 * classification logic. There is no typed signal: the SDK rejects with a plain `Error` whose message
 * is `Claude Code returned an error result: No conversation found with session ID: <id>`. If the CLI
 * ever rewords it, this stops matching and every rejection degrades to INITIALIZATION_FAILED --
 * which is the safe direction to fail (a vaguer true statement), not a wrong one. */
const RESUME_REJECTED_PHRASE = 'No conversation found with session ID';

function describeError(err: unknown): string {
  if (err instanceof Error) {
    return err.message;
  }
  return typeof err === 'string' ? err : 'the provider failed without a message';
}

/** Distinguishes "that conversation is gone" from "the provider broke". Only ever consulted for a
 * session that asked to resume, so a non-resume provider failure never reaches it. */
function classifyResumeFailure(err: unknown): 'rejected' | 'initialization_failed' {
  return describeError(err).includes(RESUME_REJECTED_PHRASE) ? 'rejected' : 'initialization_failed';
}

/**
 * Every SDK `Options` field a session gets from its config, except `hooks` and `canUseTool` (which
 * need the session's own PermissionBroker and are installed by `createSession`).
 *
 * A separate, pure function so the sidecar's CreateSessionRequest totality test can run a request
 * through the production mapping (`buildKernelSessionConfig`) AND this one and observe what the SDK
 * would be told -- without a fake query, and without a second copy of these lines that could drift
 * from the real ones. `createSession` calls this and nothing else to build its options.
 */
export function buildSessionOptions(config: ClaudeSessionConfig, clientToolPort?: ClientToolPort): Options {
  if (config.systemPrompt !== undefined && config.systemPromptPreset !== undefined) {
    throw new Error('systemPrompt and systemPromptPreset cannot both be set');
  }
  const options = policyToBaseOptions(config.policy, config.cwd, {
    account: config.account,
    hostCliPath: config.hostCliPath,
    extraMcpServers: config.extraMcpServers,
    // Without a port, one that nothing listens to, so that this function stays pure for a caller that
    // only reads the options.
    clientToolServer: config.clientTools === undefined ? undefined : (clientToolPort ?? createClientToolPort(config.clientTools, () => undefined)).sdkServer(),
    clientInteractions: config.clientInteractions,
  });
  if (config.resume) {
    options.resume = config.resume.providerSessionId;
    if (config.fork) {
      options.forkSession = true;
    }
  }
  // Only set when asked for: leaving them unset is what keeps the CLI default in force, and is
  // exactly what every session did before these existed.
  if (config.model) {
    options.model = config.model;
  }
  if (config.effort) {
    options.effort = config.effort;
  }
  // Presence distinguishes the explicit Claude Code preset (even {}) from the SDK's minimal prompt.
  // A plain string stays a full replacement; append is included only when the caller supplied it.
  if (config.systemPrompt !== undefined) {
    options.systemPrompt = config.systemPrompt;
  } else if (config.systemPromptPreset !== undefined) {
    options.systemPrompt = {
      type: 'preset',
      preset: 'claude_code',
      ...(config.systemPromptPreset.append !== undefined ? { append: config.systemPromptPreset.append } : {}),
    };
  }
  if (config.outputFormat !== undefined) {
    // A copy, so a caller mutating its config after createSession cannot change what the SDK holds.
    options.outputFormat = { type: 'json_schema', schema: config.outputFormat.schema };
  }
  return options;
}

export function createSession(
  config: ClaudeSessionConfig,
  queryFn: QueryFn = realQuery as unknown as QueryFn,
  hooks: { onDiagnostic?: (line: string) => void } = {},
): ClaudeRuntimeSession {
  // Before anything is built or spawned: a check the caller believes is configured but that has no
  // allow list to run against would be silently skipped.
  const initCheck = initCheckProblem(config);
  if (initCheck !== null) {
    throw new Error(initCheck);
  }
  const cliMode = cliPermissionModeProblem(config.policy);
  if (cliMode !== null) {
    throw new Error(cliMode);
  }
  if (config.clientTools !== undefined) {
    const clientToolsRefusal = clientToolsProblem(config.clientTools, Object.keys(config.extraMcpServers ?? {}));
    if (clientToolsRefusal !== null) {
      throw new Error(clientToolsRefusal.message);
    }
  }
  const events: ClaudeRuntimeEvent[] = [];
  const pendingPermissionEvents: ClaudeRuntimeEvent[] = [];
  // Plain `push` for the reason the permission broker's events use it: a tool call belongs to an
  // assistant message a read may be about to return.
  const clientToolPort = config.clientTools === undefined ? undefined : createClientToolPort(config.clientTools, (event) => pendingPermissionEvents.push(event));
  const options = buildSessionOptions(config, clientToolPort);
  const inputQueue = makeInputQueue();
  // The matcher from `broker.buildHookMatcher()` must exist before the real query() call can
  // happen -- options.hooks must be set BEFORE queryFn(...) is called, but the broker's `emit`
  // closure needs somewhere to push into that only exists once the real ClaudeRuntimeSession is
  // constructed. Building the broker directly (not via a session instance) breaks this
  // chicken-and-egg problem cleanly: `emit`
  // pushes into `pendingPermissionEvents`, a plain array handed to the constructor below the same
  // way `events` is, and `pump()` (not this closure) is what later drains it into `this.events`
  // and its own return value -- see `pump()`'s own comment for why that indirection through a
  // dedicated buffer, rather than pushing straight into `events`/`initialEvents`, is required.
  const gateState: PermissionGateState = { permissions: config.policy.permissions, bypassFloor: false };
  // The facts that decide who may switch to bypass and who may defer, read once: the caller keeps its
  // own policy object, and a later edit to it must not let one session both defer and switch.
  const creationPolicy: Readonly<ClaudeHostPolicy> = Object.freeze({ ...config.policy });
  // What the session offers, read once like the policy: a later edit to the caller's config must not
  // turn the question or plan path, or the plan guard, on or off for a live session.
  const offered: Pick<ClaudeSessionConfig, 'policy' | 'clientInteractions'> = Object.freeze({
    policy: creationPolicy,
    ...(config.clientInteractions === undefined ? {} : { clientInteractions: Object.freeze({ ...config.clientInteractions }) }),
  });
  // What the session knows of the CLI's mode, kept by the session and added to by the gate's hook
  // calls; read by the plan broker (a plan is only taken in plan mode) and the plan guard below.
  const cliModeEvidence = new CliModeEvidence(undefined);
  const offersPlan = planOffered(offered);
  const interactionPort = createInteractionPort(offered, (event) => pendingPermissionEvents.push(event), {
    cliMode: () => (cliModeEvidence.mayBePlanning() ? 'plan' : cliModeEvidence.current()),
  });
  const broker = new PermissionBroker(
    (event) => pendingPermissionEvents.push(event),
    (toolName): GateDecision => (gateAbstains(offered, toolName) || planGateAbstains(offered, toolName) ? { kind: 'abstain' } : gateDecision(gateState, toolName)),
    // A session that can be switched to bypass refuses every deferral: see PermissionBroker.resolve.
    // Decided from the policy it was created with, which is also what decides whether it can switch.
    () =>
      creationPolicy.permissionModeSwitchable === true
        ? 'this session was created with permission_mode_switchable, and a host that can switch a session to bypass cannot also leave decisions to the CLI\'s mode (a switch can reach the CLI before it acts on the deferral)'
        : null,
    interactionPort,
    clientToolPort,
    offersPlan
      ? {
          observeHook: (toolName, hookMode, mainThread) => {
            if (!mainThread) return;
            // A mode this kernel does not know, or none, says nothing about the others.
            if (hookMode !== undefined && KNOWN_CLI_MODES.includes(hookMode)) cliModeEvidence.fromHook(hookMode);
            // After the hook's own mode, which is the mode before the move.
            if (toolName === ENTER_PLAN_TOOL) cliModeEvidence.fromModelEntry();
          },
          mark: () => cliModeEvidence.mark(),
          // Plan mode by any account of it when the host answered: the call's own hook, a main-thread
          // hook that named no mode this kernel knows, any source now, or any account since the call was
          // raised. Unsure, the allow is withheld, which is never looser than sending it.
          answerAllow: (toolName, hookMode, raisedAt, mainThread) => {
            const unknownMode = mainThread && (hookMode === undefined || !KNOWN_CLI_MODES.includes(hookMode));
            const planning = hookMode === 'plan' || unknownMode || cliModeEvidence.mayBePlanning(raisedAt);
            return planAllowAnswer(offered, toolName, planning ? 'plan' : cliModeEvidence.current());
          },
        }
      : undefined,
  );
  // Announced, never silent. `policyToBaseOptions` above has just narrowed this session's tools in a
  // way the caller did not ask for, and under `bypass` there is no PreToolUse hook to surface it
  // later either -- so a caller that never learns about it would see tool calls simply not happen.
  //
  // It goes into `pendingPermissionEvents` and NOT `this.events`/`events`: that array is the only
  // out-of-band channel `pump()` drains into its own return value, and therefore the only one a
  // WatchSessionEvents subscriber can ever observe. See `pendingPermissionEvents`' own doc comment
  // for the `turn_started` bug this is avoiding by construction. Pushed before `queryFn` is called,
  // so it lands at sequence 1, ahead of session_ready and in the ring buffer for any replaying
  // watcher.
  //
  // The list itself is not in the payload: ProviderNotice is kind + optional subtype only, by the
  // proto's own rule. `CONSERVATIVE_BYPASS_DENY` is the exported place to read it.
  if (usesDefaultBypassDeny(config.policy)) {
    pendingPermissionEvents.push({
      type: 'provider_notice',
      kind: 'verdandi_policy',
      subtype: 'bypass_default_deny_applied',
      raw: { disallowedTools: [...CONSERVATIVE_BYPASS_DENY] },
    });
  }
  if (config.policy.permissions !== 'bypass') {
    options.hooks = { PreToolUse: [broker.buildHookMatcher(config.permissionHookTimeoutSeconds)] };
  }
  // Beside the hook, never instead of it: the hook still asks about every call, and this answers only
  // what the CLI asks on its own afterwards (see buildCanUseTool). Setting it makes the SDK pass
  // `--permission-prompt-tool stdio`; `policyToBaseOptions` has already disallowed the three tools
  // that adds, by the same predicate. Everyone else gets no `canUseTool`, exactly as before.
  if (usesProviderPermissionPrompts(config.policy)) {
    options.canUseTool = broker.buildCanUseTool();
  }
  const rawQuery = queryFn({ prompt: inputQueue.iterable, options });
  // Asked now, before this function returns and so before any sendTurn can exist, for every
  // session. Only a completion-shaped one holds its first turn until the answer is in; see
  // SessionGuards and holdsFirstTurnForAccount.
  const accountProbe = probeAccountIdentity(rawQuery, config.accountInfoTimeoutMs ?? DEFAULT_ACCOUNT_INFO_TIMEOUT_MS);
  return new ClaudeRuntimeSession(
    rawQuery,
    inputQueue,
    broker,
    events,
    pendingPermissionEvents,
    options.includePartialMessages === true,
    config.resume === undefined
      ? undefined
      : { providerSessionId: config.resume.providerSessionId, fork: config.fork === true },
    {
      accountProbe,
      holdFirstTurnForAccount: holdsFirstTurnForAccount(config),
      // Only a verified allow list closes the session; `report_only` leaves both lists unset, so the
      // fingerprint is reported and nothing is compared.
      ...(verifiesInitTools(config) === true
        ? { permittedInitTools: permittedInitTools(config), requiredInitTools: requiredInitTools(config), expectedMcpServers: expectedInitMcpServers(config) }
        : {}),
      permissionSwitch: { state: gateState, policy: creationPolicy },
      interactionPort,
      planOffered: offersPlan,
      cliModeEvidence,
      clientToolPort,
      // Read from the options the SDK was handed, so it is exactly what the CLI was told.
      interruptSparesBackgroundTasks: options.perTaskStopAffordance === true,
      ...(hooks.onDiagnostic === undefined ? {} : { onDiagnostic: hooks.onDiagnostic }),
      permissionDeniedEvents: permissionDeniedEventsFor(config.policy),
      // Copied from the options object `queryFn` was just handed, after every addition to it, so what
      // session_ready reports is what the SDK was told.
      effectiveToolOptions: {
        disallowedTools: [...(options.disallowedTools ?? [])],
        // Only ever a list here (`policyToBaseOptions`); the SDK's other form, the `claude_code` preset,
        // means the default tool set, which is what an absent `tools` reports.
        ...(Array.isArray(options.tools) ? { tools: [...options.tools] } : {}),
      },
      // Likewise copied from the options object the SDK received. `policyToBaseOptions` always sets
      // `settingSources`; the empty fallback only keeps the type honest.
      effectiveSessionOptions: {
        settingSources: [...(options.settingSources ?? [])],
        configuration: config.policy.configuration,
      },
    },
  );
}

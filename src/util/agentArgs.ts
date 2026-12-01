/**
 * Pure CLI arg builder for `grok [top-level flags…] agent [agent flags…] stdio`.
 * No vscode dependency — unit-tested.
 *
 * clap layout of the official CLI (verified with `grok --help` /
 * `grok agent --help` on 1.0.62 stable, 1.0.66 alpha and 1.0.67 stable):
 *   - `grok agent` only accepts -m/--model, --reasoning-effort, --always-approve,
 *     --leader/--no-leader, --debug/--debug-file, --agent-profile, --plugin-dir …
 *   - Session/policy flags (--permission-mode, --max-turns, …) exist ONLY on the
 *     top-level `grok` command. Placed after `agent` they fail with
 *     `error: unexpected argument '--permission-mode' found` and the agent
 *     process exits before ACP initialize (#37).
 */

/**
 * Flags that exist only as top-level `grok` options (not on `grok agent`).
 * They must appear BEFORE the `agent` subcommand.
 */
export const TOP_LEVEL_ONLY_FLAGS: readonly string[] = [
  '--permission-mode',
  '--max-turns',
  '--no-subagents',
  '--no-plan',
  '--disable-web-search',
  '--sandbox',
  '--tools',
  '--disallowed-tools',
  '--rules',
  // Hidden on 1.0.62+ (not in --help): trust the cwd for project hooks,
  // rules, skills and MCP, and persist it in ~/.grok/trusted_folders.toml.
  '--trust',
  // New in 1.0.67 (no observable effect over ACP, see #21).
  '--add-dir',
];

/** True if `flag` must be placed before `agent` (top-level-only option). */
export function isTopLevelOnlyFlag(flag: string): boolean {
  const name = flag.split('=')[0];
  return TOP_LEVEL_ONLY_FLAGS.includes(name);
}

export interface AgentArgOptions {
  /** Base args, default ['agent','stdio'] */
  baseArgs?: string[];
  model?: string;
  /** default true */
  noLeader?: boolean;
  reasoningEffort?: string;
  alwaysApprove?: boolean;
  /** Agent-level flags, inserted right after `agent` (before `stdio`). */
  extraFlags?: string[];
  /**
   * Top-level `grok` flags (e.g. `--permission-mode plan`), inserted BEFORE
   * `agent`. Pass flag/value pairs in order, e.g. `['--max-turns', '5']`.
   */
  topLevelFlags?: string[];
}

/** Top-level-only flags that take a value (`--flag <VALUE>`). */
const TOP_LEVEL_VALUE_FLAGS: readonly string[] = [
  '--permission-mode',
  '--max-turns',
  '--sandbox',
  '--tools',
  '--disallowed-tools',
  '--rules',
  '--add-dir',
];

/**
 * Agent-level options that take a value (`grok agent --help`, CLI 1.0.97).
 * `--plugin-dir` is repeatable; the others error when repeated on 1.0.97.
 */
const AGENT_VALUE_FLAGS: readonly string[] = [
  '-m',
  '--model',
  '--reasoning-effort',
  '--effort',
  '--agent-profile',
  '--plugin-dir',
  '--debug-file',
  '--leader-socket',
  '--grok-ws-origin',
  '--grok-ws-url',
  '--cli-chat-proxy-base-url',
  '--xai-api-base-url',
];

/**
 * Value flags that may be passed more than once (clap append).
 * CLI 1.0.97 marks `--plugin-dir` and `--add-dir` repeatable. A second
 * `--model`, `--sandbox`, or `--debug` is `cannot be used multiple times`
 * on 1.0.97; last-wins for ordinary flags starts in 1.0.98.
 */
const REPEATABLE_VALUE_FLAGS: readonly string[] = [
  '--plugin-dir',
  '--add-dir',
  '--allow',
  '--allowed-tools',
  '--allowedTools',
  '--deny',
  '--disallowedTools',
];

/** Spellings that are one clap option. Repeating either errors on 1.0.97. */
const FLAG_CANONICAL: Readonly<Record<string, string>> = {
  '-m': '--model',
  '--model': '--model',
  '--effort': '--reasoning-effort',
  '--reasoning-effort': '--reasoning-effort',
  '--allowed-tools': '--allow',
  '--allowedTools': '--allow',
  '--disallowedTools': '--deny',
};

/** Emitting both aborts CLI 1.0.97 (`cannot be used with`). */
const FLAG_CONFLICTS: Readonly<Record<string, readonly string[]>> = {
  '--leader': ['--no-leader'],
  '--no-leader': ['--leader'],
};

/** Flags that do not take a value. The following token is a separate argument. */
const KNOWN_BOOLEAN_FLAGS: readonly string[] = [
  '--debug',
  '--always-approve',
  '--leader',
  '--no-leader',
  '--no-subagents',
  '--no-plan',
  '--disable-web-search',
  '--trust',
  '--no-memory',
  '--minimal',
  '--verbatim',
];

function isKnownBooleanFlag(name: string): boolean {
  const canon = canonicalFlag(name);
  return KNOWN_BOOLEAN_FLAGS.includes(name) || KNOWN_BOOLEAN_FLAGS.includes(canon);
}

function flagNameOf(token: string): string {
  const eq = token.indexOf('=');
  return eq >= 0 ? token.slice(0, eq) : token;
}

function canonicalFlag(name: string): string {
  return FLAG_CANONICAL[name] ?? name;
}

function isRepeatableValueFlag(name: string): boolean {
  const canon = canonicalFlag(name);
  return REPEATABLE_VALUE_FLAGS.includes(name) || REPEATABLE_VALUE_FLAGS.includes(canon);
}

function isKnownValueFlag(name: string): boolean {
  const canon = canonicalFlag(name);
  return (
    AGENT_VALUE_FLAGS.includes(name) ||
    AGENT_VALUE_FLAGS.includes(canon) ||
    TOP_LEVEL_VALUE_FLAGS.includes(name) ||
    TOP_LEVEL_VALUE_FLAGS.includes(canon) ||
    isRepeatableValueFlag(name)
  );
}

function pairKey(name: string, value: string | undefined): string {
  return `${canonicalFlag(name)}=${value ?? ''}`;
}

/**
 * Flags already on the argv. Repeatable flags are tracked as flag+value
 * pairs so a second `--plugin-dir /b` is kept and a second identical pair
 * can be dropped. Single-value flags (and `--leader` / `--no-leader`) are
 * tracked by option so a user extra cannot repeat what the extension set.
 */
function scanPresence(argv: readonly string[]): { options: Set<string>; pairs: Set<string> } {
  const options = new Set<string>();
  const pairs = new Set<string>();
  for (let i = 0; i < argv.length; i++) {
    const tok = argv[i];
    if (!tok || tok === '-' || !tok.startsWith('-')) {
      continue;
    }
    const name = flagNameOf(tok);
    const canon = canonicalFlag(name);
    options.add(canon);
    let value: string | undefined;
    if (tok.includes('=')) {
      value = tok.slice(tok.indexOf('=') + 1);
    } else if (isKnownValueFlag(name) && i + 1 < argv.length) {
      value = argv[++i];
    } else if (
      !isKnownBooleanFlag(name) &&
      i + 1 < argv.length &&
      argv[i + 1] &&
      !argv[i + 1].startsWith('-')
    ) {
      value = argv[++i];
    }
    const repeatable = isRepeatableValueFlag(name) || (!isKnownValueFlag(name) && value !== undefined);
    if (repeatable) {
      pairs.add(pairKey(canon, value));
    }
  }
  return { options, pairs };
}

function optionBlocked(seen: { options: Set<string> }, name: string): boolean {
  const canon = canonicalFlag(name);
  if (seen.options.has(canon)) {
    return true;
  }
  const conflicts = FLAG_CONFLICTS[name] ?? FLAG_CONFLICTS[canon] ?? [];
  return conflicts.some((c) => seen.options.has(canonicalFlag(c)));
}

/**
 * Append flag/value groups. A repeatable flag keeps every distinct value.
 * A flag the extension or an earlier arg already set is dropped together
 * with its value, so 1.0.97 does not see the same option twice and a
 * dropped value is not left behind as a bare argument.
 */
function appendGrouped(src: readonly string[], dest: string[], present: string[]): void {
  for (let i = 0; i < src.length; i++) {
    const tok = src[i];
    if (!tok) {
      continue;
    }
    if (tok === '-' || !tok.startsWith('-')) {
      dest.push(tok);
      present.push(tok);
      continue;
    }
    const name = flagNameOf(tok);
    const inline = tok.includes('=');
    let value: string | undefined;
    let takeNext = false;
    if (inline) {
      value = tok.slice(tok.indexOf('=') + 1);
    } else if (isKnownValueFlag(name) && i + 1 < src.length) {
      value = src[i + 1];
      takeNext = true;
    } else if (
      !isKnownBooleanFlag(name) &&
      i + 1 < src.length &&
      src[i + 1] &&
      !src[i + 1].startsWith('-')
    ) {
      value = src[i + 1];
      takeNext = true;
    }
    const repeatable = isRepeatableValueFlag(name) || (!isKnownValueFlag(name) && value !== undefined);
    const seen = scanPresence(present);
    const skip = repeatable
      ? seen.pairs.has(pairKey(name, value))
      : optionBlocked(seen, name);
    if (skip) {
      if (takeNext) {
        i++;
      }
      continue;
    }
    dest.push(tok);
    present.push(tok);
    if (takeNext) {
      dest.push(src[i + 1]);
      present.push(src[i + 1]);
      i++;
    }
  }
}

/** Settings subset that maps to CLI flags (pure — mirrors GrokBuildConfig). */
export interface AgentFlagConfig {
  cliPermissionMode?: string;
  alwaysApprove?: boolean;
  /** Extension UI permission mode ('allow-always' → --always-approve) */
  permissionMode?: string;
  maxTurns?: number | null;
  noSubagents?: boolean;
  noPlan?: boolean;
  disableWebSearch?: boolean;
  sandbox?: string;
  tools?: string;
  disallowedTools?: string;
  rules?: string;
  debug?: boolean;
  extraCliArgs?: string[];
  reasoningEffort?: string;
  defaultModel?: string;
  /**
   * Pass top-level `--trust` so Grok trusts the workspace folder (project
   * hooks, rules, skills, MCP). Set only after the user chose "Trust folder"
   * in a trusted VS Code workspace (P1 folder-trust banner).
   */
  trustFolder?: boolean;
}

/**
 * Map extension settings to the full CLI argv (after the executable).
 * Top-level-only flags go before `agent`, agent flags between `agent` and `stdio`:
 * `grok [--permission-mode plan --max-turns 5 …] agent [--no-leader -m … --debug] stdio`
 */
export function buildAgentArgsFromConfig(
  cfg: AgentFlagConfig,
  cliArgs: string[],
  model?: string
): string[] {
  const top: string[] = [];
  const agentLevel: string[] = [];

  if (cfg.trustFolder) {
    top.push('--trust');
  }
  if (!cfg.alwaysApprove) {
    if (cfg.cliPermissionMode) {
      if (cfg.cliPermissionMode === 'bypassPermissions') {
        agentLevel.push('--always-approve');
      } else {
        top.push('--permission-mode', cfg.cliPermissionMode);
      }
    } else if (cfg.permissionMode === 'allow-always') {
      agentLevel.push('--always-approve');
    }
  }
  if (cfg.maxTurns != null && cfg.maxTurns > 0) {
    top.push('--max-turns', String(cfg.maxTurns));
  }
  if (cfg.noSubagents) {
    top.push('--no-subagents');
  }
  if (cfg.noPlan) {
    top.push('--no-plan');
  }
  // Memory: no CLI flag (removed in CLI 1.0.51); mapped to GROK_MEMORY env in connect().
  if (cfg.disableWebSearch) {
    top.push('--disable-web-search');
  }
  if (cfg.sandbox?.trim()) {
    top.push('--sandbox', cfg.sandbox.trim());
  }
  if (cfg.tools?.trim()) {
    top.push('--tools', cfg.tools.trim());
  }
  if (cfg.disallowedTools?.trim()) {
    top.push('--disallowed-tools', cfg.disallowedTools.trim());
  }
  if (cfg.rules?.trim()) {
    top.push('--rules', cfg.rules.trim());
  }
  if (cfg.debug) {
    agentLevel.push('--debug'); // exists on both levels; agent-level as before
  }
  // Raw extra args stay agent-level (advanced; user controls placement).
  // Repeatable flags (--plugin-dir) keep every value. buildAgentArgv drops a
  // second copy of a flag this function already set, so CLI 1.0.97 does not
  // abort on a repeated option.
  for (const e of cfg.extraCliArgs ?? []) {
    if (e) {
      agentLevel.push(e);
    }
  }

  return buildAgentArgv({
    baseArgs: cliArgs.length ? cliArgs : ['agent', 'stdio'],
    model: model ?? cfg.defaultModel,
    noLeader: true,
    reasoningEffort: cfg.reasoningEffort,
    alwaysApprove: cfg.alwaysApprove,
    extraFlags: agentLevel,
    topLevelFlags: top,
  });
}

/**
 * Build argv after the executable name, e.g.
 * `['--permission-mode', 'plan', 'agent', '--no-leader', '-m', 'grok-4.5', 'stdio']`
 */
export function buildAgentArgv(options: AgentArgOptions = {}): string[] {
  let args = options.baseArgs?.length
    ? [...options.baseArgs]
    : ['agent', 'stdio'];
  if (!args.includes('agent')) {
    args = ['agent', ...args];
  }
  if (!args.includes('stdio')) {
    args.push('stdio');
  }

  const flags: string[] = [];
  const topFlags: string[] = [];
  const has = (flag: string) =>
    args.some((a) => a === flag || a.startsWith(`${flag}=`)) ||
    flags.includes(flag) ||
    topFlags.includes(flag);

  const noLeader = options.noLeader !== false;
  if (noLeader && !has('--leader') && !has('--no-leader')) {
    flags.push('--no-leader');
  }

  const m = options.model?.trim();
  if (m && !has('-m') && !has('--model')) {
    flags.push('-m', m);
  }

  if (
    options.reasoningEffort?.trim() &&
    !has('--reasoning-effort') &&
    !has('--effort')
  ) {
    flags.push('--reasoning-effort', options.reasoningEffort.trim());
  }

  if (options.alwaysApprove && !has('--always-approve')) {
    flags.push('--always-approve');
  }

  // Settings and extension flags are already in `flags` / about to be in
  // `topFlags`. They win over user extras: a second copy would abort CLI 1.0.97.
  const presentForTop = [...args, ...flags];
  appendGrouped(options.topLevelFlags ?? [], topFlags, presentForTop);

  const presentForExtra = [...args, ...flags, ...topFlags];
  appendGrouped(options.extraFlags ?? [], flags, presentForExtra);

  // Agent-level flags belong on `agent`, not on the `stdio` subcommand
  const agentIdx = args.findIndex((a) => a === 'agent');
  const insertAt = agentIdx >= 0 ? agentIdx + 1 : 0;
  args.splice(insertAt, 0, ...flags);
  // Top-level-only flags go before the `agent` subcommand (#37)
  const agentPos = args.findIndex((a) => a === 'agent');
  args.splice(agentPos >= 0 ? agentPos : 0, 0, ...topFlags);
  return args;
}

/** True if -m / --model appears before `stdio` (correct clap layout). */
export function modelFlagBeforeStdio(args: string[]): boolean {
  const stdioIdx = args.indexOf('stdio');
  const mIdx = args.findIndex((a) => a === '-m' || a === '--model');
  if (mIdx < 0) {
    return true; // no model flag
  }
  if (stdioIdx < 0) {
    return false;
  }
  return mIdx < stdioIdx;
}

/**
 * True if every top-level-only flag in `args` appears before `agent`
 * (i.e. the CLI will not reject it with "unexpected argument").
 */
export function topLevelFlagsBeforeAgent(args: string[]): boolean {
  const agentIdx = args.indexOf('agent');
  return args.every((a, i) => !isTopLevelOnlyFlag(a) || (agentIdx >= 0 && i < agentIdx));
}

# Changelog

## Unreleased

## 0.4.5 – 2026-12-01

### Added
- `file://` links in assistant messages open like bare paths (Grok CLI 1.0.92). That includes percent-decoding, `#L12` / `#L12-L20`, `:line` / `:line:col`, markdown `[label](file://…)`, and Windows `file:///C:/…`. The same workspace and outside-workspace rules as a bare path apply.

### Fixed
- When the Grok CLI exits before ACP `initialize` or `session/new` — for example `--sandbox` with an unknown profile, or an unknown key in `sandbox.toml` (a hard error since CLI 1.0.90) — the chat and the session status show the `error:` lines from stderr instead of only `Agent process exited (code=1, signal=null)`. A non-zero exit later in the session includes the same tail. ANSI codes are stripped and the tail is truncated.
- `model_changed` keeps the model chip, the effort choices for that model, and the saved session in sync when CLI 1.0.90 switches models because the selected one was removed. The chat shows `Model X is no longer available, switched to Y`. The initial `model_switch` at session start does not show that note. A cold start that sends no `model_changed` still follows `configOptions`.
- Repeatable CLI flags keep each flag and its value (#21). `grokBuild.extraCliArgs` such as `--plugin-dir /a --plugin-dir /b` is no longer collapsed to `--plugin-dir /a /b`, which made the CLI exit. The same applies to repeated `--add-dir`. An identical flag+value pair may be dropped. A second copy of a flag the extension already set (`-m` / `--model`, `--reasoning-effort` / `--effort`, `--sandbox`, `--debug`, `--leader` together with `--no-leader`) is dropped with its value. CLI 1.0.97 still errors when the same flag is given twice; 1.0.98 lets the last value win.
- The token line uses the usage Grok CLI 1.0.97 actually sends (#10). `usage_update` never arrives, so the footer stayed on the CLI version. A finished turn now reads `turn_completed.usage` and the prompt response `_meta` (`totalTokens`, and `totalContextTokens` when present). `inputTokens` is used when `totalTokens` is absent. The context window also comes from the model catalog `_meta.totalContextTokens`. `usage_update` (`used` / `size` / `cost`) is still applied if a later CLI sends it. No cost is shown unless the payload includes one.

### Compatibility
- Tested with Grok CLI **1.0.92 stable** (2026-11-23, build b06756fd6256). The recommended soft floor is raised from 1.0.89 to **1.0.92**, following the policy "soft floor = latest tested stable". ACP is unchanged versus 1.0.89. Older 1.0.x keep working with a dismissable warning banner; hard floor stays 1.0.0.
- Tested with Grok CLI **1.0.97 stable** (build 945b2101f8a1). The recommended soft floor is raised from 1.0.92 to **1.0.97**, following the policy "soft floor = latest tested stable". ACP `initialize`, `session/new`, `configOptions`, and notifications are unchanged versus 1.0.92. The CLI does not send `usage_update`. Older 1.0.x keep working with a dismissable warning banner; hard floor stays 1.0.0. `--sandbox enabled` runs the `workspace` profile and `--sandbox disabled` runs `off`, without a custom profile.

## 0.4.4 – 2026-11-18

### Added
- Follow-up queue parity with the Grok CLI (#25). The next queued prompt still runs when a permission is rejected or cancelled, when the turn is cancelled by something other than Stop, and when the turn stops on the turn cap (`max_turn_requests`), repeated tool calls, or `refusal`. **Stop**, **Esc**, and **Cancel Current Turn** keep the queue and do not auto-send it. Use **Send now**, or send another message. A double-Enter or **Send now** in the first half-second after a turn starts does not cancel that turn; a draft from that second press is queued behind it.
- Question cards, elicitation (including MCP input), and plan approval raise the same modal warning a permission request already uses. Plan approval is answered from that dialog (#26).
- `x.ai/mcp_initialized` (`mcpToolCount`, `elapsedMs`) is logged on the Grok Build output channel. The setup phase `model_catalog` is accepted without a warning (#6).
- A cancelled tool call shows a neutral **Cancelled** label, including tools still open when the turn ends cancelled. Cancelling one chat does not change another chat's rows (#29).
- When a turn ends and a terminal for that session is still running, the chat shows an info line such as `1 background command still running: \`npm run dev\``. The line goes away when those terminals exit or are released (Grok CLI 1.0.79).

### Fixed
- **Stop** kills the terminal processes that session started, including commands the agent left in the background, and releases them. Open tool rows show **Cancelled**, and the background-command line is removed. Another chat's terminals are left alone. A thought that was still streaming uses the same neutral dot as a cancelled tool; a thought that already finished stays green.
- After a terminal is released, `terminal/output` and `terminal/wait_for_exit` return the last captured output and exit status. The last 16 released terminals are kept. An unknown id is an ACP error, logged once as a warning.
- A percent-encoded file link is decoded before it opens (`src/my%20file.ts` opens `src/my file.ts`). A path already written with a space is unchanged. A file literally named with `%20` still opens when the decoded path is missing (#65).

### Docs
- `grokBuild.sandbox` stays a free string passed to `--sandbox`. The setting description and the user guides (EN/DE) name the `minimal` profile and the custom-profile `workspace_write` option (CLI ≥ 1.0.82, in stable 1.0.88).

### Compatibility
- Tested with Grok CLI **1.0.89 stable** (2026-11-18, build 28be5bb1bf65). The recommended soft floor is raised from 1.0.88 to **1.0.89**, following the policy "soft floor = latest tested stable". ACP flags are identical to 1.0.88; the ACP wire is unchanged versus 1.0.88. Older 1.0.x keep working with a dismissable warning banner; hard floor stays 1.0.0.

## 0.4.3 – 2026-11-06

### Added
- A PreToolUse hook that asks shows on the permission card: hook name and reason from `_meta.hookAsk`. Execute mode, a remembered session allow-always, and the 90s timeout do not auto-allow it (the timeout rejects it). `permissionMode: allow-always` still blanket-approves (#30, #77).
- Broken project permission rules from `session/new` and `session/load` (`_meta["x.ai/permissionRuleWarnings"]`) show as a warning system notice. Paths in that notice are clickable. A later load replaces the trailing copy of the same notice (#31, #78).

### Fixed
- On Linux, `run_terminal_command` after Allow no longer fails with `Terminal error: IO Error: Internal error: "failed to deserialize response"`. Grok CLI 1.0.77 sends `terminal/create` as one shell line in `command` and no `args` (`/usr/bin/bash -lc '…'`). That string now runs through the shell. Separate `args` stay a direct spawn, so a path with spaces is still one argument. A failed spawn's negative close code (`-2`) is reported as exit code `1`.
- A file path with spaces is one link for the whole path, not the piece before the first space (`src/my file.ts`, `` `~/Library/Application Support/Grok/config.toml:12` ``). In a sentence the link stops at the end of the path. `:line` and `:line:col` still open at that position. This matches Grok CLI 1.0.74, which links spaced paths inside inline code. A relative path still needs a file extension (#65, #76).

### Compatibility
- Tested with Grok CLI **1.0.77 stable** (2026-11-06, build 50ca579fa996). The recommended soft floor is raised from 1.0.70 to **1.0.77**, following the policy "soft floor = latest tested stable". Alpha 1.0.78 is TUI-only and out of scope. Older 1.0.x keep working with a dismissable warning banner; hard floor stays 1.0.0 (#79).

## 0.4.2 – 2026-11-01

Marketplace republish with the store build. No functional change beyond the version bump.

**0.4.1** is already on the VS Code Marketplace from a manual upload of the GitHub release VSIX. That package checks GitHub Releases for a newer extension. Marketplace will not accept another 0.4.1 package, so this is **0.4.2**, packaged with `GROK_BUILD_DISTRIBUTION=store`. Store installs skip that check; the editor updates them.

## 0.4.1 – 2026-11-01

Store republish so the VS Code Marketplace and Open VSX listings pick up the live install text, plus a G-mark icon (#66). This version also ships the agent-client changes that landed on main after the 2026-10-28 notes (#68, #69, #70, #71, #72).

### Added
- While a turn is running, Enter queues a follow-up instead of dropping it. The next queued prompt is sent automatically when the turn ends (one at a time), matching the Grok CLI default `[ui] follow_up_behavior = "queue"`. The list above the composer can edit, remove, or **Send now** a row. Ctrl+Enter / ⌘+Enter stops the current turn and sends the draft (or the first queued prompt). Stop and Esc still cancel without sending the draft. Mid-turn **steer** is not implemented: the CLI injects via `x.ai/queue/interject` only for a prompt the agent already has on its own queue, and this client does not open a second `session/prompt` while a turn is busy (#72).
- File paths in Grok's answers open in the editor: relative paths under the workspace, `path:line` and `path:line:col` (1-based), and absolute paths that exist outside the workspace. A missing file shows "File not found" instead of an empty editor. `#123` opens that issue or pull request when the workspace git remote is GitHub, GitLab, Bitbucket, or a similar forge (#65, #69).

### Changed
- Icon: the four-point sparkle (it read as a Gemini-style mark) is replaced by a custom stylized **G** (not the official xAI / Grok logo). The violet rounded square and the white `>_` prompt stay. The G sits in from the top-right corner so a circular crop still contains it. Store icon, activity bar (monochrome `currentColor`), editor tab, and chat header all use it.
- Version **0.4.1**. The packaged README is the live install text already on main: Marketplace and Open VSX are the primary paths, with manual VSIX as the alternative. The 0.4.0 store packages were built before that docs fix, so their listings still showed the old "coming soon" / "Not published yet" copy.
- A prompt blocked because a fail-closed UserPromptSubmit hook timed out or crashed (Grok CLI alpha ≥ 1.0.71, `cancellationCategory: "HookDenied"`) shows an info line ("Prompt blocked because a hook failed"; German VS Code locale: "Prompt blockiert, weil ein Hook fehlgeschlagen ist") with the hook name and the CLI reason, instead of `(cancelled)`. A fail-closed PreToolUse hook does not end the turn: the tool row stays **failed** and its output is the CLI text `Hook denied: …` (#64, #68).
- **Allow for this session** on a write outside the workspace covers every file in the operating-system temp directory when that file is under it, until the agent restarts (a write approval still covers reads). The directory is the real system temp path (`os.tmpdir()`, on Windows `%TEMP%` / `AppData\Local\Temp`, including `\\?\` spellings), not a folder that is only named Temp. Other outside-workspace paths stay one file. **Allow once** stays one file (#71).

### Fixed
- Outside-workspace **Allow for this session** stays in effect for that file on Windows when a later read or write uses another spelling of the same path (`\\?\C:\…` or `\\.\C:\…` versus `C:\…`, `/` versus `\`, drive-letter case, trailing dots or spaces). A write that arrives while the dialog is open waits for it: session allow covers that write, **Allow once** still asks for the next write (#70).

### Compatibility
- Tested with Grok CLI **1.0.70 stable** (2026-10-23, first stable after 1.0.67). The recommended soft floor is raised from 1.0.67 to **1.0.70**, following the policy "soft floor = latest tested stable". Live ACP checks show no breakage (agent flags identical; `initialize` / `session/new` warm responses identical: models grok-4.7 / 4.7-build-fast / 4.6 / 4.5, reasoning efforts xhigh/high/medium/low, modes null). Older 1.0.x keep working with a dismissable warning banner; hard floor stays 1.0.0.

### Docs
- Troubleshooting: `GROK_DISABLE_EXPERIMENTS` (or `[experiments] enabled = false` in `~/.grok/config.toml`) disables all `[[experiments]]`. The extension does not set it; `grok agent stdio` inherits the variable (README, USER_GUIDE EN/DE §9).
- The extension is live on the VS Code Marketplace and Open VSX: README, INSTALL_VSIX and USER_GUIDE (EN/DE) make the store install the primary path (VS Code → Marketplace, Cursor / VSCodium / Windsurf → Open VSX, search `bhu.grok-build-vscode`), keep the manual VSIX install as an alternative, and drop the pre-launch store markers; README gets Marketplace (vsmarketplacebadges.dev; the shields.io Marketplace badge is retired) and Open VSX (shields.io) version badges (#60, #66).
- USER_GUIDE §4.12 (EN/DE). Subagent and task ids stay plain text.
- USER_GUIDE §8 (EN/DE) and TEST_CONCEPT T-F05: Windows outside-workspace paths that differ only by verbatim prefix, separators, case, or trailing dots/spaces are the same file.

## 0.4.0 – 2026-10-22

Store preparation for the VS Code Marketplace and Open VSX (#60, PR #61).

### Changed
- New name: **VS Code Client for Grok Build (Unofficial)**, marked as preview. The publisher is now `bhu`, so the extension id becomes **`bhu.grok-build-vscode`** (was `bhuertgen.grok-build-vscode`). VS Code treats this as a new extension: uninstall the old VSIX (≤ 0.3.3) to avoid two copies; settings (`grokBuild.*`) carry over, local chat history does not.
- New icon (violet rounded square with a `>_` prompt and a sparkle) replaces the xAI Grok logo everywhere: store icon, activity bar / view icon (monochrome `currentColor` SVG), editor tab and the chat header / empty state. The old logo files are removed from the package.
- Marketplace metadata: dark gallery banner, keywords, the "Programming Languages" category is removed.
- The GitHub release update check now runs only for manual VSIX installs. Store builds (packaged with `GROK_BUILD_DISTRIBUTION=store`) and gallery installs skip it; the editor updates them. New setting `grokBuild.checkExtensionUpdates` (default `true`) turns it off for VSIX installs too.

### Added
- Publish workflow (`.github/workflows/publish.yml`): on a published GitHub release (or manual run) it builds, lints, runs unit and smoke tests and packages the store VSIX, then publishes to Open VSX (`OVSX_PAT`) and the VS Code Marketplace (`VSCE_PAT`) after approval in the protected `publish` environment. A store is skipped when its secret is missing.
- Unit tests for the update-check gating (`tests/distribution.test.mjs`) and smoke checks for the store packaging (icon, metadata, `.vscodeignore`, workflow).

### Packaging
- `CHANGELOG.md` is now included in the VSIX; internal docs (`TEST_CONCEPT`, `SCROLL_TEST_PROMPT`, QA reports, screenshots), test files, the icon source and `.github/` are excluded.

### Docs
- Privacy / Data collection section in README and USER_GUIDE §8.1 (EN/DE): no telemetry, chats go through the local Grok CLI under the user's xAI account, GitHub Releases check only for manual VSIX installs, `grokBuild.githubToken` only sent to `api.github.com` (Open VSX Publisher Agreement §6).
- README install section rewritten: VS Code Marketplace / Open VSX (coming soon) plus manual VSIX install as the alternative; same in `docs/en` and `docs/de` (INSTALL_VSIX, USER_GUIDE). Trademark / affiliation note added to README and the EN/DE docs: not affiliated with or endorsed by xAI; Grok is a trademark of xAI.

## 0.3.3 – 2026-10-22

### Added
- Banner when Grok CLI ignores the project's hooks, rules (`AGENTS.md` …), skills or MCP servers because it does not trust the workspace folder. Over ACP Grok skips them silently. The banner lists what was found; **Trust folder** (only in a trusted VS Code workspace, with a confirmation) restarts the folder's agents with the top-level `--trust` flag, and Grok saves the grant in `~/.grok/trusted_folders.toml`. Open chats keep their conversation (project hooks and MCP apply right away, rules and skills in new chats); empty chats start fresh. **Dismiss** hides it per folder. New command **Grok Build: Trust Folder for Grok CLI** (#53, PR #59).

### Compatibility
- Tested with Grok CLI **1.0.67 stable**. The recommended soft floor is raised from 1.0.62 to **1.0.67**, following the policy "soft floor = latest tested stable": 1.0.67 brings the real plan start (1.0.65), the stricter `auto` allowlist (1.0.64) and folder trust for project hooks. Older 1.0.x keep working with a dismissable warning banner; hard floor stays 1.0.0 (#54, PR #59).
- `--trust` and `--add-dir` are known top-level-only flags and are placed before `agent` (#53, #21, PR #59).

### Fixed
- The **Effort** chip now appears after a cold CLI start. `session/new` can return a fallback model list without reasoning efforts; the extension now handles Grok's `_x.ai/models/update` catalog and refreshes the Model and Effort options from it (a still-valid effort choice is kept) (#55, PR #59).
- After a model switch or another agent restart, the old process exiting ~2.5 s later (Grok runs its SessionEnd hooks first) no longer marks the new session as disconnected with "Agent process disconnected". A process exit after an intentional shutdown is now expected; shutdown closes stdin, sends SIGTERM and only sends SIGKILL after 10 s (#58, PR #59).
- Restored chats no longer pile up "Session resumed", "Local history loaded" and plan-mode hint lines on every reload; a chat keeps at most one of each after its last message, and existing stacks are cleaned up on the next restore (#52, PR #59).

### Docs
- `cliPermissionMode: auto`: since CLI 1.0.64 a shell command runs without a prompt only if every sub-command matches the allowlist (setting description + USER_GUIDE EN/DE) (#56, PR #59).
- Git worktrees: Grok 1.0.67 applies the main checkout's saved "always allow" answers in worktrees; opt out with `[features] worktree_inherits_main_approvals = false` (USER_GUIDE EN/DE, #15 context) (#57, PR #59).
- USER_GUIDE §4.11 (folder trust), §4.8 (Effort after models update), ARCHITECTURE and TEST_CONCEPT (T-F07, T-M08) updated in EN and DE (PR #59).

## 0.3.2 – 2026-10-21

### Security
- `grokBuild.permissionMode: allow-once` no longer grants session-wide approval: auto-answers now pick the option by ACP kind instead of list order (CLI 1.0.62 lists the session-wide `allow_always` option first) and never match by name, so a "Disallow" / "Don't allow" option can no longer be selected as an allow. `allow-session` answers each request with `allow_once`; `allow-always` picks `allow_always` (#44, PR #50).
- Agent file reads and writes through the extension (`fs/read_text_file`, `fs/write_text_file`) are now limited to the workspace folders, even in a trusted workspace. `..` and symlinks are resolved, Windows paths compare case-insensitively, and multi-root workspaces count every folder. Paths outside ask with a modal (**Allow once** / **Allow for this session** / **Cancel** = deny); a denied request returns a clear error to the agent and is logged as a warning (#45, PR #50).

### Compatibility
- Tested with Grok CLI **1.0.62 stable** and tested up to **1.0.66 alpha** (smoke + ACP probe green). The recommended soft floor stays **1.0.62**; hard floor 1.0.0 (#39, PR #40).

### Changed
- With `grokBuild.cliPermissionMode: plan`, new sessions now start in **Plan** mode in the UI (mode button / status bar), matching the agent: from Grok CLI **1.0.65** `--permission-mode plan` really starts in plan mode. On older CLIs the UI keeps `defaultMode` and shows a `grok update` hint (#38, related #11, PR #40).
- German-variant UI strings now share one locale helper (`src/util/locale.ts`) instead of three copy-pasted checks; no visible change. `vscode.l10n` migration deferred, see ARCHITECTURE (#48, PR #50).

### Fixed
- An explicit `grokBuild.cliPath` that does not exist or is not executable no longer falls back silently to `~/.local/bin/grok`, `~/.grok/bin/grok` or `/usr/local/bin/grok`. Detection and agent start now share one path resolution; an invalid path shows an "Invalid grokBuild.cliPath" banner with **Open Setting** and no version in the header. Empty or `grok` keeps the previous fallback (#41, PR #42).
- Changing `grokBuild.cliPath` now re-detects the CLI right away: the header version, compat banner and update check follow the new binary without **Developer: Reload Window**. New sessions already used the new path; only the displayed version was stale (PR #40).
- The agent no longer fails to start when `cliPermissionMode`, `maxTurns`, `noSubagents`, `noPlan`, `disableWebSearch`, `sandbox`, `tools`, `disallowedTools` or `rules` is set. These are top-level `grok` options and are now passed **before** `agent` (`grok --permission-mode plan agent … stdio`); previously `grok agent` rejected them with `unexpected argument` (#37, PR #40).
- Disposing the extension now stops pending CLI re-detections: a queued follow-up run is dropped and an in-flight detection no longer updates the status bar or webview after deactivation (#49, PR #50).
- Partial file reads by the agent (`fs/read_text_file` with `line`/`limit`) now keep the file's line endings; CRLF files no longer come back LF-only, which could lead to line-ending churn or failed exact-match edits on Windows repos (#47, PR #50).
- Restricted Mode no longer auto-rejects read permissions: the check now uses the ACP tool kind (`edit`, `delete`, `move`, `execute` are write-like; `read`, `search`, `fetch`, `think` are not). The title fallback only applies to kind `other`/missing and no longer matches the bare word "file", so "Read file x" / "List files" work without a trust prompt (#46, PR #50).
- The **+** (new session) button and **Grok Build: New Session** now reach the CLI-path check while the CLI is not ready and show the same "Invalid grokBuild.cliPath" hint instead of doing nothing; a stale "Error: …" status line from a failed start is cleared once the CLI is ready again (PR #42).
- The Grok chat editor tab no longer goes stale after a workspace trust change. VS Code restarts the extension host when a local folder goes from Trusted to Restricted Mode, and it does not re-attach a live webview panel: the old tab stayed visible but dead (**+** did nothing) until **Developer: Reload Window**. Grok now detects the restart (same `vscode.env.sessionId`) and replaces the stale tab with a fresh one in the same column. A `WebviewPanelSerializer` also restores the tab after a window reload. On Restricted → Trusted (no restart), the trust banner now also clears in the editor tab (#51, PR #50).
- All open session tabs and the active tab now survive a window reload and an extension-host restart (Trusted → Restricted Mode). Previously only one session (last active / newest) was reopened; other tabs dropped back into History. The tab list is now saved eagerly per folder on create, open, switch and close, and a session is saved on create, at prompt start and at turn end. Each session has its own save timer (a shared one dropped other tabs' pending saves), saves are serialized, a background save no longer steals "last active", and agent metadata on reconnect no longer reorders the tab strip (#51, PR #50).

### Docs
- Everything on GitHub and in code (PRs, commits, comments, UI and setting texts, CHANGELOG) is now English; the user docs stay bilingual, with `docs/en` and `docs/de` kept in parity (PR #43).
- USER_GUIDE, TEST_CONCEPT and ARCHITECTURE (EN + DE) updated for permission modes, the workspace boundary, Restricted Mode reads, localisation and workspace trust switches (PR #50).

## 0.3.1 – 2026-10-18

### Security
- Plain **Allow** on edit approvals previously granted a session-wide "allow always" because of the option order in CLI 1.0.62; it now picks `allow_once`.

### Changed
- Recommended Grok CLI version (soft floor) raised to **1.0.62** (tested stable); hard floor stays 1.0.0 (#33).

### Fixed
- Turns ended by a hook (`continue: false`, CLI 1.0.60) now show an info line ("Turn stopped by hook"; German VS Code locale: "Turn durch Hook beendet") with hook name and reason instead of `(cancelled)` or nothing (#34).
- Write approvals for binary/unreadable files (CLI 1.0.54) show a clean "unreadable – no preview" hint; no diff is attempted against binary content (#35).
- The inline permission card now resolves when the native modal answers the request, and leftover cards are cleared at turn end.

## 0.3.0 - 2026-10-13

### Added
- **ACP elicitation** support, including multi-select prompts (#2).
- **Config chips** for Effort and model at session start; `@file#range` mentions with **Alt+K** (#27, fixes #8, #9).
- **`grokBuild.memory`** setting, passed to the CLI via `GROK_MEMORY` (#32, fixes #28).
- Session tabs row, Escape-to-cancel and chord-leak guard in the webview (#5).

### Changed
- Minimum supported Grok CLI version raised to **1.0.52**, with compatibility banners (#1).
- New keybindings using **Ctrl+Shift+G** chords; **Alt+G** and **Ctrl+Esc** removed (#27).

### Fixed
- Scroll-stick and streaming fixes: scrolling up while streaming works, and line breaks are preserved (#4, closes #3).

### Known issues
- The Windows check for the Ctrl+Shift+G chords is still open (see the comment on #27).


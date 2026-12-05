# int — connect any coding agent to Introsio

## Attempt workspaces

### Immutable checkpoints and handover

Before completing a managed task, a trusted executor can call its `captureArtifact({ handover, inputArtifactIds, publish })` callback. Commit the task's changes in the attempt worktree first. The handover requires a `summary` and accepts lists of `interfaces`, `decisions`, `verification` and `remaining` items. An optional `supersedes` ID records a rewritten checkpoint.

Local capture is the default. Pass `publish: true` to publish the exact committed SHA to a protected checkpoint branch. GitHub publication requires an active checkpoint ruleset on the linked repository. The runner verifies the branch tip and owned range, and retries reconcile the existing checkpoint. See [ADR-0019](../docs/adr/0019-immutable-task-artifacts.md).

When the project selects a Phase 7 repository verification policy, checkpoint publication also requires the server's trusted workflow/credential preflight. The runner refuses changes to `.github/` and policy-protected source paths before pushing, preserving the local checkpoint for review. Candidate refs are independently checked by the server before publication and advancement. See [ADR-0022](../docs/adr/0022-server-verification-engine.md) for the conservative supported CI profile and setup requirements.

### Live file activity

With a task claimed in a prepared workspace, run `int workspace watch ATTEMPT_ID --provider codex` in another terminal. The collector reads `INTROSIO_ACTIVITY_ACCESS_TOKEN` from the host environment and registers an independently authenticated reporting session. Keep this credential outside model context. `--api` selects an HTTPS API base or loopback development endpoint. `--once` sends a single scan. After renewing a retired login, use `--new-session` to replace its reporting grant and retain the old pending metadata.

Execute → Agents shows sessions, last heartbeats, local commit observations and staged/unstaged file metadata. Observations have workspace provenance because people and other processes may also edit the files. The collector excludes known secret/generated paths and ignored files, batches filesystem notifications, rescans periodically and replays its journaled pending snapshot after a lost response. It sends metadata about at most 200 files per observation. Reporting credentials are omitted from CLI output.

The local runner stores its registry and attempt journals under `~/.introsio/runner` (or `INTROSIO_HOME/runner`). Link a project explicitly with `int project link PROJECT_ID --root /absolute/repository --repository OWNER/REPO`. Use `int runner init`, `int agent list` and `int workspace list|reconcile` to inspect local capabilities and retained attempts.

Trusted host integrations create a transport with `createRunnerTransport({ getAccessToken })`, open a project-scoped `openRunnerSession`, and call `runWorkerOnce` with a trusted executor. The server issues a private worker credential, authorizes the exact attempt and pins the linked repository commit. `runWorkspaceProcess` provides native executable supervision for a locally trusted adapter. Vendor adapters report manual launch capability. Workspaces are retained when authority is unavailable or termination is uncertain.

For managed integration runs, trusted hosts can use `runWorkerLoop` from `runner/runnerLoop.mjs`. Register actual capability tags, declared resources and launch/resume support in `openRunnerSession({ transport, projectId, profile })`, then pass the adapter's capabilities and executor to the loop. The host waits through `waitForWork` outside the model and launches only after a fresh claim. It fetches exact dependency SHAs and preserves the attempt's reserved base. Cancellation, idle timeout and offline retries are bounded. The executor must call the supplied `completeTask` and receive server confirmation to finish; otherwise the runner retains a checkpoint for review. Unsupported adapters return `manual_action_required`. See [ADR-0021](../docs/adr/0021-dependency-scheduling-and-worker-wake.md).

Run `int workspace watch ATTEMPT_ID --provider codex` against a ready managed attempt. The collector uses the same attempt journal and verifies repository, branch and base history before each scan. Reporting credentials stay in private local state and are removed from workspace listings. Integrations can supply `activityClient({ accessToken: async () => ... })` with a rotating credential source.

Hard CPU/RAM/disk isolation, supervision of escaped processes and provider-specific authentication require OS or provider adapters. Review retained work before removing any workspace.

One command connects your coding agents to Introsio, gives them
`/introsio-execute` for running a Developer Mode project, `/introsio-pause` and
`/introsio-resume` for stopping anywhere and continuing exactly, and installs
hooks that keep Introsio in step with what the agent actually did.

## Install

Needs Node 18 or newer and one or more coding agents.

```bash
npx introsio setup            # try it once, nothing stays installed
```

```bash
npm install -g introsio       # keeps the `int` command (`introsio` works too)
```

```bash
int setup                     # connect your agents, once per computer
```

From a clone, to run the code in a checkout instead of the published package (in
the Introsio monorepo this folder is `agent-kit/`):

```bash
node cli.mjs setup            # from the monorepo root: node agent-kit/cli.mjs setup
```

`setup` finds the agents on this computer, or takes `--agents claude,codex,…`. It
installs **globally**, so it works in every repository you open, and copies the
hook engine to `~/.introsio/kit`, so the hooks never depend on this checkout.

| Agent | Connect (MCP) | Commands (`/introsio-execute`, `-pause`, `-resume`) | Hooks |
|---|---|---|---|
| Claude Code | `claude mcp add` (user scope) | `~/.claude/commands/` | blocking |
| Codex | `~/.codex/config.toml` | `/prompts:introsio-execute` (and `-pause`, `-resume`) | blocking |
| Gemini CLI | `~/.gemini/settings.json` | `~/.gemini/commands/` | blocking |
| Cursor | `~/.cursor/mcp.json` | `~/.cursor/commands/` | blocking (stop-hook reliability varies by Cursor version) |
| OpenCode | `opencode.json` | `commands/` | blocking (a plugin) |
| VS Code (Copilot) | user `mcp.json` | prompt file | none |
| Windsurf | `mcp_config.json` | `int print-execute` / `print-pause` / `print-resume` → paste as workflows | none |

**Signing in.** No key is stored anywhere. Each agent signs in through its own MCP
OAuth flow (Introsio supports dynamic client registration and PKCE). `setup` tells
you the exact step for each agent, for example `/mcp` in Claude Code or
`codex mcp login introsio`.

## How it works

The agent runs a project with the server's loop: `claimTask` → work → `completeTask`
with an outcome (ADR-0008). The hooks never call Introsio themselves; they have no
credential. They watch the agent's own Introsio calls and make sure it finishes
the loop.

- **After each Introsio call**, the hook records what the session holds: a
  successful `claimTask` opens a task, a successful `completeTask` (or `updateTask`
  to blocked/pending) closes it, and a refused call changes nothing. State lives
  in `~/.introsio/sessions/<session>.json`, one file per session, so parallel
  agents never collide.
- **When the agent tries to stop** with a task still open, it is sent back once,
  with the exact call to make — and told to follow what the user asked first: if
  the user only wanted the task claimed or asked to pause, it releases it instead
  of doing the work. Stopping again with the same tasks open is taken as a
  decision: it is let go with a visible warning and not asked again. Agents whose
  hooks don't see MCP calls have the open set rebuilt from the transcript, read
  incrementally.
- **When the server takes a task away**, the hook lets go of it and says why, so
  the stop is never held for work nobody can finish: the task was deleted, another
  worker holds it now, or the person reset the project's execution
  (`CLAIM_REVOKED_BY_RESET`: that work no longer counts, so the agent leaves it and
  claims the next).
- **When a daily MCP budget is used up** (`PLAN_LIMIT_REACHED`), the agent is told
  when it resets and to pause what it holds. A refused `claimTask` leaves no claim,
  so it may stop; pausing and completing are reporting calls the budget never
  refuses.
- A hook costs **no tokens** unless it prints. The engine decides in under a
  millisecond; one hook process, including Node start-up, takes about 50 ms.
  `INTROSIO_HOOKS=off` turns every hook off for a session.

The hooks also include the following checks. Each one can be switched off
(`int disable <name>`).

| Feature | What it does |
|---|---|
| `stop-guard` | No finishing while a claimed task is open |
| `test-gate` | `completeTask` waits for the repo's check command (`int gate set "npm test"`). Passes are cached per work tree, and a failure sends the last 40 lines back |
| `shipped-gate` | **local** mode: work must be committed. **github** mode: committed, pushed, off the default branch, `outcome.branch` recorded |
| `push-guard` | No push to the default branch, no force push, no mirror, no `--all`; in local mode, no push at all. Also checked inside `bash -c` / `sh -c` / `eval` wrappers (a guard-rail, not a sandbox: script files and other interpreters are not inspected) |
| `secrets` | Commits and pushes adding keys, private keys or `.env` files are refused, naming the file:line, never the value |
| `scope` | One soft note per file edited outside the files the task names |
| `worker-id` | Refuses a claim with another live session's workerId, and a second claim without one |
| `compact-recovery` | After context compaction: the task, workerId, subtask progress and context revision |
| `lease` | One reminder when a claim is 60% through its lease with no progress reported |
| `reread` | Refuses once a context read the agent already has, or a schedule read straight after `nowReady` |
| `log` | `~/.introsio/log.jsonl`, summed up by `int stats` |
| `pause` | Snapshots the working tree when a task is paused, and checks the repository against a pause before it is resumed (below) |
| `shared-tree` | Refuses once a claim in a folder another live agent session is working in, naming `int worktree add` (below); the second claim goes through |
| `inputs` | After a claim, names each dependency branch (`inputs[].outcome.branch`) the task's starting point does not contain yet, with the merge command |
| `wait` | When other workers hold all the ready work (`all_claimed`), tells the agent to `int wait` and claim again, and sends one stop back |

The gates and git guards only act in sessions that have used Introsio, and only
on tasks that session claimed. Completing a personal task, or pushing in a repo
that has nothing to do with Introsio, is never touched.

### Modes: keep the code on this computer, or ship it to GitHub

| Mode | Before a task can be Done | `git push` |
|---|---|---|
| `github` (auto when the Introsio project is linked to a GitHub repository) | committed, pushed on its own branch, `outcome.branch` recorded | allowed, except to the default branch or forced |
| `local` (auto otherwise) | committed | blocked |
| `off` | no check | no check |

Set a mode per repository with `int mode local`, `int mode github`,
`int mode off` or `int mode auto`.

## Pause and resume

Agents run out of usage, context or time in the middle of a task. Two commands
make that safe (ADR-0011 in the Introsio repository):

```
/introsio-pause [--release] [note]     # in the agent, before it stops
/introsio-resume [task id | project]   # in any agent, any time later
```

```bash
int paused                            # in a terminal: what is paused or interrupted on this computer
```

**Pause** settles the subtasks, then calls `pauseTask` with a note written for
someone with none of the conversation, the next steps, the subtask it was on and
the git position. Introsio keeps the task in progress, ends the lease, and never
hands it to another worker automatically. At that moment the hook saves the whole
working tree (tracked changes and untracked files) as a commit under
`refs/introsio/paused/<taskId>`: your branch, files, index and stash are not
touched, and the ref is never pushed. It also checks the branch and commit the
agent reports against the real ones. `--release` commits (and in github mode
pushes) the work first and hands the task to any worker.

**Resume** reads the pause without claiming the task, and the hook compares the
repository with it, in code, and answers:

| Verdict | Means | The agent then |
|---|---|---|
| **EXACT** | same repository, branch, HEAD and working tree as the pause | takes the task back (`claimTask { taskId, resume: true }`) and continues from the note |
| **DRIFT** | something moved: other branch, new commits (listed with authors), HEAD behind, rewritten history, files changed since the pause, the unfinished work wiped (with the exact `git restore` command from the snapshot), the task edited | shows you the differences and asks: restore, continue as it is, or leave it paused |
| **BLOCKED** | wrong repository, a merge/rebase half done, the unfinished code only on another computer, another live session on the task | does not resume, and says why |

If an agent died without pausing, resume names the task as **interrupted**, with
the dead session's workerId, so it is taken over at once instead of waiting for
the lease to expire. Completing the task removes its snapshot;
`int paused --prune [--days 30]` removes old ones.

| # | Case | What happens |
|---|---|---|
| P1 | Usage cut off before any pause | The task shows as interrupted (local session dead); resume takes it over with that workerId |
| P2 | Cut off between the snapshot and `pauseTask` | No ref is kept (written only after the pause lands); resume treats it as P1 |
| P3 | Two resumes of one pause | Compare-and-swap on the pause: the second is refused, naming who resumed it |
| P4 | A worker that does not hold the task pauses it | Refused (409) |
| P5 | The lease ran out before the pause | Allowed while nobody else took the task |
| P6 | Someone took the task after the lease ran out | Refused, and the hook drops the claim (R16) |
| P7 | Other workers looking for work | A paused task is never handed out; `reason: "paused"` when only paused work is left; resuming a task another live session is working is BLOCKED |
| P8 | `--release` | Refused while the task's files are uncommitted; once committed, any worker gets the task and the note |
| P9 | Completed, blocked or personal tasks | Cannot be paused |
| P10 | Branch switched, commits added, reset back, rebased or force-pushed | DRIFT with each difference named |
| P11 | Working tree reset or cleaned | DRIFT with the exact `git restore --source=<snapshot>` command, run only after you agree |
| P12 | Untracked and ignored files | Untracked files are in the snapshot; ignored files never are |
| P13 | Not a git repository, detached HEAD, merge or rebase half done | Paused without a snapshot / recorded as no branch / resume BLOCKED until it is finished |
| P14 | A snapshot that takes too long (huge tree) | The pause goes through without one, and says so; resume compares file lists |
| P15 | Secrets | Only paths and commit ids go to Introsio; `refs/introsio/*` can never be pushed |
| P16 | The task was edited while paused | Resume says to re-read it before coding |
| P17 | Several tasks held, one paused | The others still hold the stop |
| P18 | Windows / macOS path spellings | One repository key (R24) |
| P19 | Agents without hooks (VS Code, Windsurf) | The commands list the same checks to run by hand |
| P20 | Completed, undone, released or moved out of in-progress in the app | The pause ends; completing removes the snapshot and local record |

Tests: `test/pause.test.js` (real git repositories, the real hook script), and the
server's `backend-node/src/tests/agentPause.test.js`.

## Parallel agents

Several agents can run one project at the same time — any mix of Claude Code,
Codex, Cursor and the rest. Introsio's server hands each ready task to exactly one
worker (an atomic claim), passes each task the outcomes of the tasks it builds on,
and orders the work so the longest chain starts first. On your computer, four rules
keep the agents from getting in each other's way:

1. **One folder per agent.** Two agents in one working tree share one branch and
   one set of files: a `git switch` by one moves the other's next commit, `git add
   -A` takes the other's half-done files, and every test run sees the other's
   unfinished code. Give each agent its own git worktree:

   ```bash
   int worktree add w2          # ../<repo>-w2 on branch agent/w2
   ```

   ```bash
   int worktree list            # every worktree and the agent working in it
   ```

   ```bash
   int worktree remove w2       # once its work is merged; the branch is kept
   ```

   All worktrees share the repository, so a branch made in one is visible in the
   others, and `int mode` / `int gate` (set once, anywhere) apply to all of them —
   a worktree with settings of its own keeps them. Untracked files (`node_modules`,
   `.env`) are not copied, and a dev server needs its own port per worktree.
   The `shared-tree` hook refuses, once, a claim made in a folder another live
   agent is working in.
2. **Start from the code you build on.** A task's dependencies may still be on
   their own branches. `/introsio-execute` merges each `inputs[].outcome.branch`
   before the work starts (github mode: off the default branch; local mode: into the
   current branch), and records `outcome.branch` in both modes so the tasks after it
   can do the same. The `inputs` hook names any branch that is still missing, with
   the command.
3. **Wait, don't quit.** When every ready task is held by another worker, claimTask
   answers `all_claimed` with `retryAfter`. The agent runs `int wait <retryAfter>`
   (at most 4 minutes per call) and claims again — a task finished early unlocks the
   next ones at once. The `wait` hook sends a stop back once; after an hour the
   agent reports what is still held and stops.
4. **End with integration.** A plan with parallel work ends with one task that
   depends on every task nothing else depends on: it merges all their branches,
   runs the whole test suite and fixes what breaks between the pieces.

The Free plan runs one worker per project at a time (`parallelClaimsPerProject`);
Pro runs five. Tests: `test/parallel.test.js`.

## Edge cases (researched, reproduced, fixed)

Each of these was first reproduced against the earlier kit, then fixed, and is kept
as a regression test in `test/edgecases.test.js` (same numbers).

| # | What broke | What the kit does now |
|---|---|---|
| R1 | Agents run the hooks of parallel tool calls at the same time; concurrent writes lost claims (10 of 12 kept) | Every session update runs under a per-session lock (`lib/lock.mjs`): the holder's pid is in the lock; an abandoned lock (owner gone, after a 2 s grace — on Windows a released lock lingers while another process has it open) is taken over through a guard that re-checks it, a live holder's only after 60 s; release retries Windows' transient errors. A waiter goes on unlocked after 6 s and then saves only its own changes, merged into what is on disk (`mergeSessionChanges`, under the lock again). Atomic writes retry a rename Windows refuses while the file is open (`lib/jsonFile.mjs`) |
| R2 | A timed-out test gate left its child processes (test workers) running | The gate runs in its own process group; on timeout, on exit, or if the agent kills the hook, the whole group is killed (`lib/processTree.mjs`) |
| R3 | A diff over 16 MB made the gate cache blind to changes, so stale passes were reused | The cache key is the `git stash create` tree id plus every untracked file's size/mtime; an unreadable tree is never cached |
| R4 | A bare `git push` from a branch whose upstream is main went through | A bare push is checked against `@{push}` (honours `push.default`) |
| R5 | The person's own uncommitted files blocked the agent's completion forever | Only the task's files are checked (edited this session ∪ `outcome.files`); with none known, the refusal says to list them |
| R6 | A Claude subagent's stop was blocked by its parent's claim | `SubagentStop` is not hooked |
| R7 | A claim on a deleted task re-blocked every later stop | A 404 drops the claim; a set that was let go never re-blocks |
| R8 | Payloads without a session id all shared one "unknown" session | The agent process id becomes the session key |
| R9 | A crashed session's workerId was refused after a restart | A clash counts only if the other agent process is alive (or, without a pid, heard from in the last 10 min) |
| R10 | A failing gate printing one huge line flooded the context | Output tail: 40 lines × 300 chars, 3000 in all; every message at most 6000 chars |
| R11 | AWS's documented example key (in tests everywhere) blocked commits | Lines with `EXAMPLE`, `int:allow-secret`, `pragma: allowlist secret`, `gitleaks:allow` or `nosec` are skipped |
| R12 | GUI apps (Cursor, VS Code) start without the shell's PATH, so `node` (nvm, fnm, Homebrew) wasn't found | Global hooks name the absolute Node that ran `int setup`; `int doctor` warns when it disappears |
| R13 | Windows paths were written with doubled backslashes | Paths in commands use forward slashes |
| R14 | A gate timeout above the agents' 900 s hook timeout was accepted, so the agent cut the hook off and the completion went through unchecked | At most 840 s, enforced by the CLI and the engine |
| R15 | Codex Stop got empty stdout where Codex expects JSON | Codex always gets JSON (`{}` when there's nothing to say) |
| R16 | A task another worker took over still held this session | A 409 naming another worker drops the claim and tells the agent |
| R17 | The guard made the agent do work the user had said not to do (found in a real Claude Code run) | The message puts the user's instruction first and offers release (`statusState: "pending"`); one reminder only |
| R18 | An agent that keeps stdin open hung the hook | The payload is read until it parses (2 s idle, 10 s cap) |
| R19 | A long Codex transcript was re-parsed on every stop (85 MB: ~300 ms each) | Read incrementally from a saved offset (~50 ms after the first) |
| R20 | The re-read guard refused context to a subagent that never had it | The refusal says to call again; the second identical call goes through |
| R21 | A parallel worker without a workerId was told to reuse its parent's | It is told to pick its own (`<id>-2`) |
| R22 | A hand-broken settings file was silently replaced by the next command | Commands refuse to write a settings file they cannot read; hooks keep running on defaults |
| R23 | Internal hook errors vanished | They go to `~/.introsio/errors.log` (1 MB, rotated); `int doctor` shows recent ones; the agent still gets valid output |
| R24 | On Windows, git (`C:/…`), Node (`C:\…`) and temp folders (`MAHESH~1`) spell one folder three ways, so `int mode` / `int gate` settings were never found by the hooks and edited files looked "outside" the repo (found on the first Windows run) | One canonical spelling (`canonicalPath` / `repoKey` in `lib/paths.mjs`, case-insensitive on Windows) for every settings key and file comparison; CI now runs on Windows, macOS and Linux |
| R25 | `git push --all origin` went through: the guard skipped `--all`, which pushes every local branch, the default one included | `--all` / `--branches` are refused in github mode; `--tags` still passes |
| R26 | `bash -c "git push origin main"` (or a wrapped commit of a key) went through: the quoted script was one word with no `git` in it | `sh`/`bash`/`zsh`/`dash`/`ksh -c` and `eval` scripts are checked like the bare command (behind `env`/`sudo` prefixes, nested up to 3 levels) for both the push guard and the secrets check |
| R27 | Two agents started in one checkout overwrote each other's branch and committed each other's files | `shared-tree` refuses, once, a claim in a folder another live session holds a task in; `int worktree add` gives each agent its own (`test/parallel.test.js`) |
| R28 | `int mode` / `int gate` set in the main checkout did nothing inside a linked worktree (its path is another settings key) | Settings are looked up for the worktree, then for the repository's main checkout (`git rev-parse --git-common-dir`); the CLI writes them repository-wide |
| R29 | A task whose dependency sat on an unmerged branch started from the default branch without that code | `/introsio-execute` merges `inputs[].outcome.branch` first; the `inputs` hook names each missing branch with its merge command |
| R30 | A parallel worker that found every ready task taken stopped for good, leaving the rest to one agent | claimTask's `all_claimed` → `int wait` and claim again; the `wait` hook sends one stop back. The server answers `all_claimed` (retry now) when every task it tried was won by workers claiming at the same moment, instead of a misleading "nothing can start" |

Tested end to end with Claude Code 2.1.312 (headless `claude -p`, a stub Introsio
MCP server over stdio, the installed hooks):
- a claim is recorded from Claude's real payload, and the stop is refused until `completeTask`;
- "only claim it" leaves the work undone, and the agent stops after one reminder;
- a failing gate refuses the first `completeTask` in PreToolUse; the agent reads the
  failure, fixes it, commits locally (local mode: no push) and completes.

## Commands

```
int setup [--agents a,b] [--project <repo>] [--toolset developer|execute|all] [--url <mcp url>] [--dry-run]
int uninstall [--agents a,b] [--project <repo>]
int status | doctor
int mode github|local|off|auto
int gate set "<cmd>" [--timeout <sec>] | gate off | gate run | gate
int features | enable <name> | disable <name>
int claims | claims clear
int paused [--prune [--days 30]]
int worktree add <name> [--base <ref>] [--branch <b>] [--dir <path>] | worktree list | worktree remove <name> [--force]
int wait <seconds | ISO time> [--max 240]
int stats [--since 7d] [--project <id>] [--json]
int print-execute | print-pause | print-resume
```

- `--project <repo>` installs into one repository instead (committed, so a team
  shares it). The kit is copied to `<repo>/.introsio/kit` and the configs use
  repo-relative paths.
- `--toolset` chooses which Introsio tools the agents load, and is remembered.
  `developer` (the default) plans and executes. `execute` is the slim set for
  running a plan that already exists — the 13 tools of the claim → complete loop,
  pause / resume and the hand-off, about a third of the tool definitions an agent
  carries on every turn. It cannot create or edit a plan; switch back with
  `int setup --toolset developer`.
- `--url` points the agents at another MCP server, such as a local backend; it is
  remembered.
- A config file with comments is never rewritten. `setup` prints what to add to it.
- `uninstall` removes only what `setup` added.

## Layout

`int runner init` creates one local runner identity in
`~/.introsio/runner/registry.json`. `int runner status --json` reads it for
scripts. Initialization is safe to repeat and returns the same ID across
processes. Keep the registry with the host's local state when restoring it.

- `cli.mjs` — the `int` command
- `runner/agentRegistry.mjs` — local runner identity and registry
- `runner/projectLinks.mjs` — explicit local GitHub checkout links, validated before use
- `runner/workspaceJournal.mjs` — durable attempt identity and provisioning journal
- `runner/workspaceManager.mjs` — internal authorized pinned-commit worktree provisioning and read-only recovery inspection
- `runner/providers/` — provider capability discovery, explicit manual launch/stop fallback, checkpoint and resume interface
- `runner/workspaceRecovery.mjs` — conservative reconciliation; unknown or superseded authority retains all work
- `runner/workspaceResources.mjs` — private per-attempt resource directories, allowlisted process environment and loopback socket reservations
- `runner/runnerTransport.mjs` — stateless authenticated MCP client and private protocol-v2 worker session; refuses legacy execution and unexpected endpoint/attempt changes.
- `runner/processJournal.mjs` — unresolved process launch journal blocks automatic relaunch after a crash without trusting persisted PIDs.
- `runner/supervisedProcess.mjs` — internal trusted executable supervision, timeout, cancellation and repeated lease checks. Windows termination is best effort; Job Objects, crash-time process containment, and provider-specific authentication are not certified. No automatic headless launch is exposed.

`int workspace reconcile --json` performs offline read-only reconciliation. Without a verified server transport, all authority is unknown and no work is removed. Port reservations remain exclusive only until released; providers must handle bind collisions. Resource directories are not OS confinement.

`int agent list --json` reports local provider availability without executing providers or inspecting their credentials. No headless provider is certified yet.

`int workspace list --json` inspects managed attempts. No force removal or automatic cleanup is offered. Provisioning is an internal API requiring a verified server-authorization adapter; the CLI deliberately cannot provision from an untrusted local packet. Worktrees isolate indices and files, not OS permissions. Windows directory ACL hardening and authenticated remote integration are separate release gates.

Local linking (no remote API call, fetch, checkout or push): `int project link <projectId> --root <checkout> --repository <owner/name>`. Use `int project verify <projectId>` to revalidate origin and local Git metadata. A link is not server authorization; provisioning must also validate the authorized repository identity and pinned commit. Existing links are never silently replaced. Git 2.31+ is required.
- `agents/<agent>.mjs` — one adapter per agent: detect, connect, command, hooks, uninstall, status
- `hook/introsio-hook.mjs` → `normalize.mjs` (each agent's payload into one shape) → `engine.mjs` (the decisions) → `respond.mjs` (each agent's output format)
- `hook/features/*.mjs` — one pure module per feature
- `opencode/introsio.template.js` — the OpenCode plugin (it imports the same engine)
- `templates/execute.md`, `pause.md`, `resume.md` — the three command procedures, rendered into each agent's command format

Tests: `npm test` in this folder. They use plain
`node:assert/strict`, a scratch HOME and real git repositories.

Hook formats follow each agent's documentation as of October 2026. Agents change
these often: run `int doctor` after updating an agent.

## Publishing a release (maintainers)

The package is `introsio` on npm (commands `int` and `introsio`).

1. Bump `version` in `package.json` and describe the release in `CHANGELOG.md` (`int doctor` tells users on older hooks to re-run `int setup`), and merge.
2. Add the repository secret `NPM_TOKEN` once (an npm Automation token that may publish `introsio`).
3. Tag the release; `.github/workflows/agent-kit-release.yml` runs the tests, checks the tag against the version, and publishes with provenance:

```bash
git tag agent-kit-v0.4.0 && git push origin agent-kit-v0.4.0
```

To publish by hand instead: `npm login`, then `npm publish` from this folder (the tests run first via `prepublishOnly`).

The code is edited only in the Introsio monorepo's `agent-kit/` folder. The
standalone [Introsio-cli](https://github.com/introsio/Introsio-cli) repository is
a mirror of that folder, updated from the monorepo root (never edited directly):

```bash
git fetch cli
git subtree split --prefix=agent-kit -b cli-only
git push cli cli-only:main
```

## License

[MIT](./LICENSE) © 2026 Introsio. This license covers the `int` CLI in
`agent-kit/` only; the Introsio service it connects to is a separate product.

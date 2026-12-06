# Managed attempt workspaces

These optional tools accompany the [agent setup and execution hooks](../README.md).
The CLI can link and inspect local state; provisioning and execution require an
authenticated trusted host. Current vendor adapters expose manual launch, and
live provider/staging acceptance remains pending.

## Inspect local runner state

Run these from a terminal, replacing the project, checkout and repository values:

```bash
int runner init
int project link PROJECT_ID --root /absolute/repository --repository OWNER/REPO
int project verify PROJECT_ID
int agent list --json
int workspace list --json
int workspace reconcile --json
```

Use a Git 2.31+ checkout with the expected GitHub `origin`. Linking validates local
Git metadata and does not fetch, push or authorize remote execution. Existing
links are not silently replaced. `reconcile` is read-only; unknown authority
retains all work. There is no CLI provisioning, automatic launch or cleanup command.

## Immutable checkpoints and handover

Before completing a managed task, a trusted executor can call its `captureArtifact({ handover, inputArtifactIds, publish })` callback. Commit the task's changes in the attempt worktree first. The handover requires a `summary` and accepts lists of `interfaces`, `decisions`, `verification` and `remaining` items. An optional `supersedes` ID records a rewritten checkpoint.

Local capture is the default. Pass `publish: true` to publish the exact committed SHA to a protected checkpoint branch. GitHub publication requires an active checkpoint ruleset on the linked repository. The runner verifies the branch tip and owned range, and retries reconcile the existing checkpoint. See [ADR-0019](https://github.com/RASAPALLI-MAHESH/Introsio/blob/main/docs/adr/0019-immutable-task-artifacts.md).

When the project selects a Phase 7 repository verification policy, checkpoint publication also requires the server's trusted workflow/credential preflight. The runner refuses changes to `.github/` and policy-protected source paths before pushing, preserving the local checkpoint for review. Candidate refs are independently checked by the server before publication and advancement. See [ADR-0022](https://github.com/RASAPALLI-MAHESH/Introsio/blob/main/docs/adr/0022-server-verification-engine.md) for the conservative supported CI profile and setup requirements.

## Live file activity

With a task claimed in a prepared workspace, run `int workspace watch ATTEMPT_ID --provider codex` in another terminal. The collector reads `INTROSIO_ACTIVITY_ACCESS_TOKEN` from the host environment and registers an independently authenticated reporting session. Keep this credential outside model context. `--api` selects an HTTPS API base or loopback development endpoint. `--once` sends a single scan. After renewing a retired login, use `--new-session` to replace its reporting grant and retain the old pending metadata.

Execute → Agents shows sessions, last heartbeats, local commit observations and staged/unstaged file metadata. Observations have workspace provenance because people and other processes may also edit the files. The collector excludes known secret/generated paths and ignored files, batches filesystem notifications, rescans periodically and replays its journaled pending snapshot after a lost response. It sends metadata about at most 200 files per observation. Reporting credentials are omitted from CLI output.

The local runner stores its registry and attempt journals under `~/.introsio/runner` (or `INTROSIO_HOME/runner`). Link a project explicitly with `int project link PROJECT_ID --root /absolute/repository --repository OWNER/REPO`. Use `int runner init`, `int agent list` and `int workspace list|reconcile` to inspect local capabilities and retained attempts.

`int runner init` creates an identity on this computer. Settings → Connected apps lists MCP clients you approved through OAuth. Execute → Workspace shows workers with active claims and authenticated workers currently waiting for work. Project agent activity starts after a worker claims a task, provisions its workspace and starts the activity watcher.

Trusted host integrations create a transport with `createRunnerTransport({ getAccessToken })`, open a project-scoped `openRunnerSession`, and call `runWorkerOnce` with a trusted executor. The server issues a private worker credential, authorizes the exact attempt and pins the linked repository commit. `runWorkspaceProcess` provides native executable supervision for a locally trusted adapter. Vendor adapters report manual launch capability. Workspaces are retained when authority is unavailable or termination is uncertain.

For managed integration runs, trusted hosts can use `runWorkerLoop` from `runner/runnerLoop.mjs`. Register actual capability tags, declared resources and launch/resume support in `openRunnerSession({ transport, projectId, profile })`, then pass the adapter's capabilities and executor to the loop. The host waits through `waitForWork` outside the model and launches only after a fresh claim. It fetches exact dependency SHAs and preserves the attempt's reserved base. Cancellation, idle timeout and offline retries are bounded. The executor must call the supplied `completeTask` and receive server confirmation to finish; otherwise the runner retains a checkpoint for review. Unsupported adapters return `manual_action_required`. See [ADR-0021](https://github.com/RASAPALLI-MAHESH/Introsio/blob/main/docs/adr/0021-dependency-scheduling-and-worker-wake.md).

The collector uses the same attempt journal and verifies repository, branch and base history before each scan. Reporting credentials stay in private local state and are removed from workspace listings. Integrations can supply `activityClient({ accessToken: async () => ... })` with a rotating credential source.

Hard CPU/RAM/disk isolation, supervision of escaped processes and provider-specific authentication require OS or provider adapters. Review retained work before removing any workspace.

## Verification, integration and delivery

Managed tasks reserve an exact integration base and dependency artifacts. A local
test report or successful process exit does not establish server CI verification,
integration or delivery. The service verifies candidate-specific evidence before
advancing the shared integration ref. Delivery requires a separate owner-approved
plan and fresh server checks.

The production service defaults to observation mode. New managed work depends on
the deployment stage, project enrollment and owner pause state. Publishing this
CLI or running `int setup` does not change those settings. Existing uncertain
remote operations are reconciled while local attempt work is retained. See the
[managed execution rollout ADR](https://github.com/RASAPALLI-MAHESH/Introsio/blob/main/docs/adr/0025-managed-execution-release.md)
and [operations runbook](https://github.com/RASAPALLI-MAHESH/Introsio/blob/main/docs/runbooks/managed-execution-release.md)
for service release evidence and recovery.

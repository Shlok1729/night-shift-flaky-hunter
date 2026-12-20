# Prompt 03 — real targets, then the fix pipeline

Run this in TWO Tirion sessions (Part A, then Part B) to keep each context small.
Do not touch anything not named here. No refactors. No new dependencies.
After each part: `npm run lint` and `npm test` must pass. Then stop and print a 10-line summary.

## Verified facts (do not re-discover)
- Node v24.11.0. `node --test` accepts glob patterns as arguments (no shell needed).
- node:test reporter events carry `data.name`, `data.file`, `data.nesting`, `data.details.error`.
  Suites also emit `test:pass`/`test:fail`; use only events where `data.details.type !== 'suite'`.
- Tirion headless: `tirion -C <dir> --prompt @<file> --build-provider-profile <google|groq|openai>
  --build-base-model <model> --reasoning-effort low --access workspace
  --prompt-permission-mode fail-on-ask --max-model-requests <N> --format jsonl`.
- Omega subagent (recipe 52): `createShellSubagentProfile({id,name,command,args,env,timeoutMs})`,
  `new CommandSubagentRunner().run({ task, profile, sandbox: new LocalSandbox({ mode: 'local', root, inheritEnv: false }) })`.
- Agents: `agent(...)` + `agentStep(...)` from `@future-agi/omega-core`, model from `createModel()` in `src/omega/models.ts`.
- SonarCloud public API, no token: `GET https://sonarcloud.io/api/qualitygates/project_status?projectKey=<key>&pullRequest=<n>`
  returns `projectStatus.status` in `OK | ERROR | NONE`. Use global `fetch`.
- Our forks: `https://github.com/Shlok1729/undici`, `https://github.com/Shlok1729/pino`.
  Sonar keys `Shlok1729_undici`, `Shlok1729_pino`. `gh` CLI is logged in.
- Measured: undici full suite ≈45 s, 1949 tests, one real flaky test
  (`test/http2-goaway-refusal-storm.js`, fails ~1 in 6 full runs, never alone).
  pino ≈48 s, 564 tests. So flakes are load-dependent: ALWAYS measure with the FULL suite.

---

## Part A — run real targets (hunter only)

1. `targets.json` → exactly:
```json
[
  { "name": "undici", "repo": "https://github.com/Shlok1729/undici", "branch": "main",
    "setup": [["npm", "run", "generate-pem"]],
    "testArgs": ["--expose-gc", "--test-timeout=180000"], "testGlobs": ["test/*.js"],
    "sonarKey": "Shlok1729_undici" },
  { "name": "pino", "repo": "https://github.com/Shlok1729/pino", "branch": "main",
    "setup": [["npm", "run", "transpile"]],
    "testArgs": [], "testGlobs": ["test/*.test.js", "test/transport/*.test.js"],
    "sonarKey": "Shlok1729_pino" }
]
```
   Keep the `fixture` target working when `targets.json` is missing (tests rely on it):
   fixture = `{ name:'fixture', repo:'local', testGlobs:['*.test.mjs'], testArgs:[], setup:[] }`.
2. `HuntTarget` (and `TargetConfig` in `src/types.ts`) gain `setup?: string[][]`, `testArgs?: string[]`,
   `testGlobs?: string[]`, `sonarKey?: string`. Update every tool `inputSchema` to allow them, and
   `defaultTargets()` in `supervisor.ts` to copy them.
3. `hunt-workflow.ts`:
   - Clone with `git clone --depth 1 --branch <branch>`. Then run each `setup` command via
     `execFileSync` with the absolute `npm` binary and `createFixedEnv()`; only `npm` is allowed
     as the first element, otherwise throw.
   - Delete `detectFramework`; framework is always `node:test`.
   - `runNodeTest`: args = `['--test', ...testArgs, '--test-reporter=./.omega-json-reporter.mjs', ...testGlobs]`.
     Shuffle no longer reorders files (node runs files concurrently anyway); remove the `shuffle`
     flag from the rerun step args and schema.
   - Test identity = `` `${relative(workspaceDir, data.file)}::${data.name}` `` (skip suites, see facts).
   - **Do not put per-test results in the checkpoint** (1949 tests × 100 runs would make it huge).
     The rerun tool writes full results to `<jobStateDir>/runs/rerun_NNN.json` and returns only
     `{ rerunIndex, passed, failed, total, failedTests: [{ id, message }] }` (message = first 300 chars
     of `details.error.message`). Pass the job state dir into the workflow input as `jobStateDir`.
   - Tally: a test is flaky if it appears in `failedTests` of ≥1 run AND failed in fewer runs than
     the number of runs in which it ran (read the per-run files to know it ran). Tests failing in
     every run are `alwaysFailing` (environment), reported but never fixed. Output
     `{ flakyTests: [{ id, failed, runs, messages: string[] (max 3 unique) }], alwaysFailing: string[] }`.
4. Supervisor: deeper rounds double reruns but cap at `RERUNS` from env (default 100).
5. Tests: existing fixture tests and the SIGKILL crash test must still pass unchanged in spirit
   (update ids only if needed). Add one unit test for the tally rules above using fake run files.

---

## Part B — fix pipeline (Analyst → Fixer → Verifier → PR → Sonar gate)

Make `src/omega/fix-workflow.ts`: one Omega workflow per fix job, checkpointed exactly like the
hunt (same `checkpointSaver`, resume via `runner.resume`). Steps, each a separate step so a kill
never repeats finished work:

1. `prepare` (tool): fresh clone of the fork into `workspaces/fix-<jobId>`, run setup, create
   branch `nightshift/<jobId>`. Record `baselineFailing` = the hunt's `alwaysFailing` list.
2. `reproduce_01..reproduce_K` (tool, K = `REPRO_RUNS` default 12): full suite runs, same rerun tool.
   Then `repro_tally`: count failures of the target test. If 0 → output
   `{ outcome: 'not-reproduced' }` and stop (no model calls, no PR).
3. `analyst` (agentStep, model chain): input = test id, up to 3 failure messages, failure rate,
   and the test file text (max 400 lines around the test). Output strict JSON
   `{ cause: FlakeCause, evidence: string, plan: string }`. Parse failure → one retry, then
   `cause: 'unknown'`.
4. `fixer` (tool → `CommandSubagentRunner` + `createShellSubagentProfile` running Tirion headless,
   cwd = fix workspace). Prompt file written to `<jobStateDir>/fixer-prompt.md` containing:
   the analyst JSON, the failure messages, and these rules: edit ONLY the test file; never skip,
   delete, `.only`, `todo`, or comment out assertions; never just raise a timeout/threshold without
   explaining why in a code comment; keep the test's intent. Provider/model from env
   `FIXER_PROFILE` (default `google`) / `FIXER_MODEL` (default `gemini-3-flash-preview`),
   `--max-model-requests` from `FIXER_MAX_REQUESTS` (default 12), timeout 15 min.
   Save Tirion's jsonl output to `<jobStateDir>/fixer.jsonl` (this is our evidence Tirion did it).
5. `guard` (tool): `git diff --name-only` must equal exactly the test file; diff must not add
   `.skip`, `skip:`, `.only`, `todo`, or remove an `assert`/`t.assert`/`expect` line. Fail → outcome
   `rejected-by-guard` with the reason; no PR.
6. `verify_001..verify_N` (tool, N = `VERIFY_RUNS` default 30): full suite runs on the fixed code.
   `verify_tally`: pass only if the target test failed 0 times AND no test outside
   `baselineFailing` failed in any run more often than it did during reproduce. Record
   `pAtOldRate = (1 - reproRate)^N` (chance of N clean runs if still flaky). Fail → `not-verified`.
7. `publish` (tool): commit (`fix(test): stabilize <test name> [night-shift]`), push branch to the
   fork, `gh pr create --repo Shlok1729/<name> --base <branch> --head nightshift/<jobId>` with a body
   containing cause, evidence, repro rate, verify result, `pAtOldRate`, and "Fixed by Tirion (headless),
   orchestrated by Omega". NEVER target any repo but `Shlok1729/*`; assert this in code.
8. `sonar_gate` (tool): poll the PR gate every 60 s up to 30 min. `OK` → `merge-ready`;
   `ERROR` → `blocked-by-sonar`; timeout/`NONE` → `gate-unknown`. Fail closed: never merge anything,
   ever. Output the final outcome object.

Supervisor robustness (found in a real undici run): today a failed job throws out of
`runShiftSupervisor` and ends the whole shift. Instead: mark the job `failed` with the error
message, log it, and continue with the next job. A failed job is never retried automatically.

Supervisor: after each hunt job, queued `fix` jobs run (max `MAX_FIXES`, default 10, across the
shift) before the next hunt round. Fix jobs use the same `state/jobs/<id>/checkpoint.json` +
resume path. Log every step to the shift log like hunts. If deadline passes mid-job, finish the
current step, checkpoint, and exit cleanly.

Tests (offline, temp dirs, no network, no model calls): unit-test `guard` with three fake diffs
(clean edit, `.skip` added, second file touched) and `verify_tally` math. Make `fixer` and
`publish` injectable so a test can stub them; do not call real Tirion, gh, or Sonar in tests.

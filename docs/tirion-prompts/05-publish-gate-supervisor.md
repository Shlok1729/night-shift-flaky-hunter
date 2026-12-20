# Prompt 05 — PR, SonarQube gate, and a supervisor that survives the night

Touch ONLY `src/omega/fix-workflow.ts`, `src/shift/supervisor.ts`, and their tests.
Reuse existing helpers (`git`, `createFixedEnv`, `checkpointSaver`, `readSavedCheckpoint`,
`createJobLogger`); do not copy code blocks (SonarQube fails the gate at 3% duplication).
Finish with `npm run lint` and `npm test` green, then a 10-line summary. No commit.

## Verified facts
- `git push` to `https://github.com/Shlok1729/*` already works (gh is the git credential helper).
- gh binary: `/opt/homebrew/bin/gh`. Sonar API needs no token:
  `GET https://sonarcloud.io/api/qualitygates/project_status?projectKey=<sonarKey>&pullRequest=<n>`
  → `projectStatus.status` is `OK | ERROR | NONE` (NONE = not analyzed yet). Use global `fetch`.
- A PR only gets a gate after SonarCloud analyzes it (a few minutes).

## 1. fix-workflow.ts: two steps after `verify_tally`, before `fix_summary`
- `publish` (tool `fix_publish`), args: workspaceDir, baseSha, testId, target, jobId, plus the
  analyst/repro/verify contents. Steps:
  1. Refuse unless `target.repo` starts with `https://github.com/Shlok1729/` → throw `publish-refused: <repo>`.
  2. `git reset --soft <baseSha>` (folds any fixer commits), `git add -- <testFile>`,
     commit with `-c user.name=night-shift -c user.email=night-shift@users.noreply.github.com`,
     message `fix(test): stabilize <test name> [night-shift]`.
  3. `git push --force -u origin nightshift/<jobId>`.
  4. If a PR already exists for that head (`gh pr list --repo Shlok1729/<name> --head nightshift/<jobId> --json number,url`),
     reuse it; else `gh pr create --repo Shlok1729/<name> --base <branch> --head nightshift/<jobId> --title <msg> --body-file <jobStateDir>/pr-body.md`.
     The body: test id, cause, evidence, plan, repro rate (x of K runs), verify result (0 of N failed),
     pAtOldRate formatted as a percentage, and the line
     "Fixed by Tirion (headless), orchestrated by Omega. Nothing is merged by the agent."
  Returns `{ prNumber, prUrl }`. Make `publish` injectable like the fixer (`options.publisher`).
- `sonar_gate` (tool `fix_sonar_gate`): poll every `SONAR_POLL_MS` (default 60000) up to
  `SONAR_TIMEOUT_MS` (default 1800000). `OK` → `merge-ready`, `ERROR` → `blocked-by-sonar`,
  timeout or still `NONE` → `gate-unknown`. Never merges. Make the fetch injectable (`options.fetchGate`).
- `fix_summary` now uses the gate result for `outcome` and adds `prUrl`. Remove `'verified'`
  from the union only if nothing else uses it.
- `fixOutcomeFromError`: unknown messages map to a new outcome `'error'`, not `'gate-unknown'`;
  `publish-refused: …` maps to `'error'` too.

## 2. supervisor.ts
- **Fix jobs checkpoint and resume exactly like hunt jobs**: same `jobDir(job.id)`, same
  `createJobLogger` (generalize its type to accept a fix job), `runner.resume(...)` when a
  checkpoint exists. In the main loop, a `currentJobId` that points to a running fix job is resumed.
- `runFixJob`: on `result.status !== 'succeeded'`, map the error text with `fixOutcomeFromError`.
  Store `job.outcome` (FixJobOutcome) on the job; status `completed` for expected stops
  (`not-reproduced`, `rejected-by-guard`, `not-verified`), `failed` for `error`. Log one supervisor
  line per finished fix job with outcome, reason and prUrl.
- **Never let one job end the shift**: wrap each `runHuntJob`/`runFixJob` call; on a thrown error
  mark the job `failed` with `job.error = message`, clear `currentJobId`, save, log, continue.
- `baselineFailing` for a fix job = the hunt's `alwaysFailing` (store `alwaysFailing` on the hunt job
  from the tally output). Today it wrongly gets `flakyTests`.
- `MAX_FIXES` (env, default 10): count fix jobs that reached the fixer step or later across the
  shift; once reached, leave the remaining fix jobs `pending` with a log line "fix budget reached".
- Pass `jobStateDir: jobDir(job.id)` and `workspaceRoot: WORKSPACES_DIR` as today.
- `describeShiftState` shows fix jobs with their outcome and prUrl.

## 3. Tests (offline)
- publish refuses a non-Shlok1729 repo (no git calls happen).
- sonar_gate with an injected fetch: `NONE, NONE, OK` → `merge-ready`; `ERROR` → `blocked-by-sonar`;
  always `NONE` with a tiny timeout → `gate-unknown`.
- supervisor: a hunt job whose target cannot be cloned (repo = a missing local path) is marked
  `failed` and the shift still runs the next job.
- The existing SIGKILL crash test and all other tests stay green.

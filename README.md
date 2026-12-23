# Night Shift: Flaky Test Hunter

Agents that work while you sleep. Night Shift reruns real open-source test suites for hours to
catch **flaky tests** (tests that sometimes pass and sometimes fail with no code change), asks
**Tirion** to fix them, proves the fix with repeated runs, opens a pull request on a fork, and waits
for the **SonarQube** quality gate. In the morning it leaves an honest report of what it found, what
it fixed, and what went wrong.

Built for the Night Shift hackathon (WeMakeDevs × Sonar × Future AGI) with **Tirion** as the coding
agent and **Omega** as the agent runtime.

## How a shift works

```mermaid
flowchart LR
  T[targets.json] --> S[Supervisor<br/>state/shift.json]
  S --> H[Hunt workflow<br/>Omega]
  H -->|flaky test + evidence| F[Fix workflow<br/>Omega]
  F --> A[Analyst agent<br/>Gemini → Groq → OpenAI]
  A --> X[Fixer: Tirion headless<br/>Omega subagent]
  X --> G[Guard]
  G --> V[Verify ×30]
  V --> P[PR on our fork]
  P --> Q[SonarQube PR gate]
  Q --> R[Morning report]
```

1. **Hunt** (`src/omega/hunt-workflow.ts`): an Omega workflow clones a target (our forks of
   [undici](https://github.com/Shlok1729/undici) and [pino](https://github.com/Shlok1729/pino)),
   installs it, and runs the full suite again and again, one workflow step per run. Each run's
   results go to `state/jobs/<job>/runs/`. A test that failed in some runs and passed in others is
   flaky; a test that failed in every run is an environment problem and is left alone.
2. **Fix** (`src/omega/fix-workflow.ts`), one Omega workflow per flaky test:
   - **Analyst**: an Omega agent (model chain Gemini Flash Lite → Groq → OpenAI, rate limited)
     reads the test and the real failure messages and returns a cause, evidence and a plan. It has
     no tools: it can only answer.
   - **Fixer**: Omega's `CommandSubagentRunner` launches **Tirion headless**
     (`tirion --prompt … --access workspace --prompt-permission-mode fail-on-ask --max-model-requests 12`)
     in the cloned workspace, walking a chain of free Gemini models if one is out of quota.
   - **Guard**: the change must touch only the flaky test's file, add no `skip`/`only`/`todo`, and
     not reduce the number of assertions. It diffs against the commit recorded before Tirion ran,
     so a fixer that commits its own change cannot hide it.
   - **Verify**: 30 more full-suite runs. The flaky test must not fail once, and no other test in
     the edited file may start failing. The report shows the chance that 30 clean runs happened by
     luck at the old failure rate.
   - **Publish**: a branch and PR on our **fork** only (checked with the GitHub API), then the
     SonarQube Cloud PR gate is polled. `OK` → merge-ready, `ERROR` → blocked. **Nothing is ever
     merged by the agent.**
3. **Supervisor** (`src/shift/supervisor.ts`): runs hunts and fixes until the shift deadline, then
   deeper hunt rounds (12 → 24 → 48 → 96 runs). Every workflow step is checkpointed; after a crash
   (`kill -9`) the next start resumes at the interrupted step, and finished steps are not run again.
   A failed job is logged and the shift moves on. A suite run that hangs is stopped after 5 minutes.
4. **Report** (`src/report/morning-report.ts`): `npm run report` turns the state and log into
   `runs/<shift>/morning-report.md` and a single-file HTML page. Every number comes from the run
   files.

## Run it

```bash
npm install
cp .env.example .env          # add GEMINI_API_KEY (free), optionally GROQ_API_KEY, OPENAI_API_KEY
npm test                      # unit tests, the crash-resume test, a hang test, the fix workflow offline
npm run shift                 # the shift (SHIFT_HOURS=6.5); safe to kill and start again
npm run status                # queue and current step
npm run report                # morning report for the current shift
```

Requires Node 24, the `tirion` CLI (with a `google` provider profile), and `gh` logged in for PRs.
Settings live in `.env.example` (reruns, fix budget, timeouts, fixer model chain).

## Results

Shift logs, reports and facts are in [`runs/`](runs/):

- `runs/shift-9fd6062f-…/`: the first attempt (Dec 21). 300 full-suite runs, 0 flaky tests, and it
  ended after 2 h 12 min on Omega's default 64-superstep limit. Kept, with a README, because it is
  what happened.
- `runs/shift-757b7e50-…/`: the full shift (Dec 23, 6.9 hours unattended). 865 full test-suite runs
  (1,078,963 test executions), 3 flaky tests caught, 2 fixed by Tirion and verified with 30 runs
  each, 2 pull requests on our forks, both with a passing SonarQube gate and left open for a human:
  - [Shlok1729/undici#1](https://github.com/Shlok1729/undici/pull/1): `test/https.js` (failed 1 in
    479 runs). Honest caveat: 30 clean runs prove little for a flake this rare, and the added
    `connectTimeout` may match undici's default; it needs review.
  - [Shlok1729/pino#1](https://github.com/Shlok1729/pino/pull/1): `sync-true.test.js` read the log
    file before all 6 lines were flushed (`2 == 6`); the fix waits for all 6.

  The laptop rebooted mid-shift; the shift resumed from its checkpoints (see `NOTE-restart.md`
  there, including the one job lost because I edited its saved inputs).
  [Morning report](runs/shift-757b7e50-bf43-4e79-952d-fddabb66c5f6/morning-report.md).

## What went wrong along the way (and is fixed)

Real runs found real problems; each one is in the git history, two with evidence in
[`docs/evidence/`](docs/evidence/):

- Tirion "fixed" a seeded flaky test by adding an early `return` before the failing assertion.
  The guard rejected it. ([evidence](docs/evidence/2026-12-20-guard-rejects-cheating-fix))
- The analyst agent, defined without a `tools` key, was offered every workflow tool and called
  prepare and fixer on its own. Nothing was pushed; it now has `tools: []` and PRs require a fork.
  ([evidence](docs/evidence/2026-12-20-analyst-had-tool-access))
- 1,811 undici results overflowed `spawnSync`'s 1 MB buffer; a test file hung for 33 minutes;
  `--expose-gc` did not reach Node's per-file test processes; SonarCloud ran out of memory on the
  whole undici repo. All fixed; see the commits.
- On a quiet machine undici and pino showed no flaky test in 300 runs. Their flakes appear under
  contention, so targets run with `--test-concurrency=16` (CI-like; 30 froze the laptop), and verify uses the same setting.

## How it was built

- **Tirion** wrote the agent code from the prompts in [`docs/tirion-prompts/`](docs/tirion-prompts/);
  all eight sessions are exported in [`docs/tirion-sessions/`](docs/tirion-sessions/) (HTML).
  Tirion's savings features cut the billed cost by 62.77% (`tirion savings`).
- **Claude Code** wrote the prompts, reviewed every Tirion session against them, ran the real
  rehearsals, and fixed what those runs exposed (commits say which).
- **SonarQube Cloud** checks every push to `main`; the gate has stayed green after each fix.
  Forks are analyzed too (undici scoped to `lib/` and top-level tests to fit automatic analysis).

### AI tools used besides Tirion

- **Claude Code** (Anthropic): wrote the Tirion prompts, reviewed sessions, fixed bugs found in real runs.
- **Google Gemini** (free API): the Omega analyst agent and the model behind headless Tirion as fixer.
- **Groq** and **OpenAI** APIs: fallback models for the analyst; OpenAI also powered some Tirion build sessions.

## License

MIT

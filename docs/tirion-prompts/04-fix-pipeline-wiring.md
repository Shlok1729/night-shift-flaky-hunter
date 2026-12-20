# Prompt 04 — wire the fix pipeline (B1)

Part B left `src/omega/fix-workflow.ts` as scaffolding: the workflow has only an analyst step, the
fixer runs `node --version`, and nothing calls prepare/reproduce/guard/verify. Wire it for real.
Touch ONLY `src/omega/fix-workflow.ts`, `src/omega/fix-workflow.test.ts`, and the small exports
listed in step 1 of `src/omega/hunt-workflow.ts`. Do not touch `supervisor.ts` (that is prompt 05).
Finish with `npm run lint` and `npm test` green, then a 10-line summary. No commit.

## 1. Reuse the hunter, do not copy it
In `hunt-workflow.ts` export (rename nothing else):
- `prepareWorkspace(target: HuntTarget, workspaceDir: string): void` = the existing `copyTarget` +
  `installDependencies` + `runSetupCommands` + `writeReporter`, in that order.
- `runSuiteOnce(args: { target: HuntTarget; workspaceDir: string; runsDir: string; runIndex: number }): SuiteRunResult`
  = the existing `runNodeTest` with `testArgs`, `testGlobs`, `nodeOptions` from the target, writing
  the run file into `runsDir` (create it). Make `runNodeTest` take `runsDir` instead of `jobStateDir`
  and keep the hunt behaviour identical (hunt passes `join(jobStateDir, 'runs')`).
In `fix-workflow.ts` delete its own copies: `fixedBinary` for npm, `createFixedEnv` duplicate of the
hunt one if you can import it (export it from hunt as `createFixedEnv`), `cloneTarget`, `runSetup`,
`setupCommands`. Keep `fixedBinary` only for `git`.

## 2. The workflow: `createFixWorkflow(job: FixJobInput)`
Every step is a `toolStep` except the analyst. Step ids and what each tool does:

| id | tool | does |
|---|---|---|
| `prepare` | `fix_prepare` | `prepareWorkspace(target, wsDir)` where `wsDir = join(workspaceRoot, 'fix-' + jobId)`, then `git checkout -B nightshift/<jobId>` in wsDir. A local target is copied, not cloned, so if `wsDir/.git` is missing first run `git init -q`, `git add -A`, `git -c user.name=night-shift -c user.email=night-shift@localhost commit -qm baseline` (the guard needs a git diff). Returns `{ workspaceDir, testFile }` with `testFile = testId.split('::')[0]`. |
| `reproduce_01`..`reproduce_K` | `fix_run` | `runSuiteOnce({ target, workspaceDir, runsDir: join(jobStateDir,'repro'), runIndex: i })`, returns `{ runIndex, targetFailed: boolean }` only (keep checkpoint small). |
| `repro_tally` | `fix_repro_tally` | reads `repro/*.json`; returns `{ reproRate, failures, runs, messages }` (messages = up to 3 unique failure messages of the target test). |
| `gate_repro` | `fix_gate` | if `failures === 0` throw an Error with message `not-reproduced` (see 4). |
| `analyst_input` | `fix_analyst_input` | returns `{ prompt }`: test id, reproRate, messages, and up to 400 lines of the test file around the first line that contains the test name. Asks for strict JSON `{ "cause": one of FlakeCause, "evidence": string, "plan": string }`. |
| `analyst` | agentStep | `agentStep('analyst', analystAgent, { inputFrom: 'nodes.analyst_input.content.prompt' })` |
| `analyst_parse` | `fix_analyst_parse` | parse `{{nodes.analyst.content}}`: take the first `{...}` block, validate cause; on failure return `{ cause: 'unknown', evidence: '', plan: raw text (max 1000 chars) }`. |
| `fixer` | `fix_fixer` | real Tirion, see 3. Returns `{ exitCode, changedFiles }`. |
| `guard` | `fix_guard` | existing `guardFixDiff`, plus: `git status --porcelain --untracked-files=all` must list no new file except `.omega-json-reporter.mjs` (a fixer could otherwise add files `git diff` never shows). If not ok throw Error `rejected-by-guard: <reason>`. |
| `verify_001`..`verify_N` | `fix_run` | same tool, `runsDir: join(jobStateDir,'verify')`. |
| `verify_tally` | `fix_verify_tally` | existing `verifyTally` over the run files of repro/ and verify/; if not ok throw Error `not-verified: <reason>`. Returns `{ reproRate, pAtOldRate, verifyRuns }`. |
| `output` | outputStep | from a final `fix_summary` tool that merges analyst_parse + repro_tally + verify_tally into `FixJobOutcome` with `outcome: 'verified'` (publish/Sonar come in prompt 05). |

K = `Number(process.env.REPRO_RUNS ?? 12)`, N = `Number(process.env.VERIFY_RUNS ?? 30)`, read when
the workflow is built. Add `'verified'` to the `FixJobOutcome['outcome']` union. Pass job fields to
tools with `{{input.*}}` templates exactly like `createHuntWorkflow` does.

## 3. Fixer = Tirion headless through an Omega subagent (this is the core of the project)
```ts
const tirion = '/Users/shlok/.local/bin/tirion'; // override with env TIRION_BIN
createShellSubagentProfile({ id: 'tirion-fixer', name: 'Tirion fixer', command: tirion,
  args: ['-C', wsDir, '--prompt', '@' + promptPath,
         '--build-provider-profile', process.env.FIXER_PROFILE ?? 'google',
         '--build-base-model', process.env.FIXER_MODEL ?? 'gemini-3-flash-preview',
         '--reasoning-effort', 'low', '--access', 'workspace',
         '--prompt-permission-mode', 'fail-on-ask',
         '--max-model-requests', process.env.FIXER_MAX_REQUESTS ?? '12', '--format', 'jsonl'],
  env: { HOME: process.env.HOME ?? '', PATH: <the fixed PATH> }, timeoutMs: 15 * 60 * 1000 })
new CommandSubagentRunner().run({ task: <prompt text>, profile, sandbox: new LocalSandbox(wsDir) })
```
Write the prompt file to `<jobStateDir>/fixer-prompt.md` as readable markdown (not JSON): test id,
test file path, reproRate, failure messages, the analyst's cause/evidence/plan, and the rules
already in `writeFixerPrompt`. Save the subagent result (stdout = Tirion's jsonl) to
`<jobStateDir>/fixer.jsonl`. Make the fixer injectable: `createFixRunner({ fixer?: (ctx) => Promise<void> })`
so tests never start Tirion.

## 4. Models and expected stops
- `createFixRunner(options)` builds `new OmegaRuntime({ tools, providers: new ProviderRegistry().register(model) })`
  with `model = options.model ?? createModel()` from `./models.js`, and the analyst agent uses
  `model: model.id`. Delete the hard-coded `'openai:gpt-5.4-mini'`. Tests pass a fake `ModelProvider`.
- Expected stops (`not-reproduced`, `rejected-by-guard: …`, `not-verified: …`) are thrown errors so the
  workflow stops there. Export `fixOutcomeFromError(message): FixJobOutcome` that maps them.

## 5. Tests (offline: no network, no Tirion, no real model)
One workflow test on the local flaky fixture (`src/fixtures/flaky-sample`, target
`{ name:'fixture', repo:'local', testGlobs:['*.test.mjs'] }`), REPRO_RUNS=4, VERIFY_RUNS=3:
fake model returns `{"cause":"randomness","evidence":"x","plan":"y"}`; injected fixer edits the
flaky test file so it always passes (replace its random check with a constant) → outcome `verified`,
`fixer-prompt.md` exists, and `repro/` has 4 files, `verify/` has 3. Keep the existing guard and
verifyTally tests.

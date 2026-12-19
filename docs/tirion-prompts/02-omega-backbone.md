# Tirion prompt 02: put Omega at the core (Phase 1, redo)

> Run in Tirion **Build** mode: "Read docs/tirion-prompts/02-omega-backbone.md and do it."

## Why this redo

The first attempt did not use Omega at all: nothing imports `@future-agi/*`, and
`src/core/checkpoint.ts` / `state.ts` / `run-state.ts` are home-made checkpointing.
The hackathon **requires** the agents to run on Omega, and judges score how well
Omega is used. Replace the home-made orchestration with Omega's real APIs.

## Facts already verified (do not re-investigate)

- Installed: `@future-agi/omega-core` 1.5.0. The cookbook in `workspaces/omega-docs/examples/cookbook`
  imports from `@omega/core`. **In this project that same module is `@future-agi/omega-core`.**
  (`@omega/core/testing` helpers are NOT available; do not use them.)
- These exports exist in `@future-agi/omega-core` and are what we use:
  `defineWorkflow, inputStep, toolStep, agentStep, outputStep, tool, ToolRegistry,
  OmegaRuntime, ProviderRegistry, AgentWorkflowRunner, createProviderFromModel,
  withModelFallbacks, defineTeam, agent, createOmega, CommandSubagentRunner,
  createShellSubagentProfile, LocalSandbox, SubagentSupervisor, FileSubagentSessionStore`.
- Read **`examples/cookbook/39-crash-safe-workflow/index.mjs`** closely. It is the pattern:
  `defineWorkflow({ id, name, steps }).workflow`, an `onEvent` handler that saves
  `event.checkpoint` to disk (temp file + rename) on `event.kind === "workflow.checkpointed"`,
  `runner.run(workflow, { input })`, and on restart
  `runner.resume(workflow, { input: checkpoint.state.input }, { checkpoint })`.
  Completed nodes are never re-run.
- Models: `createProviderFromModel("google:gemini-3.5-flash-lite", { env: process.env })`
  reads `GEMINI_API_KEY`. `groq:<model>` reads `GROQ_API_KEY`. `openai:<model>` reads `OPENAI_API_KEY`.
  Chain them with `withModelFallbacks(primary, [fallback1, fallback2])`.
- Load `.env` with Node's built-in `--env-file=.env` (Node 22). Add no dotenv dependency.

## What to build

### 1. Remove the home-made orchestration
Delete `src/core/checkpoint.ts`, `state.ts`, `run-state.ts`, `pipeline.ts`, `workflow.ts`,
`manifest.ts` and their tests, plus every folder under `runs/` created by earlier test runs.
**Tests must write to OS temp dirs, never to `runs/`.** `runs/` holds real shift logs only.

### 2. `src/omega/models.ts`
`createModel()` returns `withModelFallbacks(gemini-3.5-flash-lite, [groq:openai/gpt-oss-20b, openai:gpt-5.4-mini])`,
including only providers whose API key env var is set. Wrap it in a call budget:
`MAX_MODEL_CALLS_PER_HOUR` (default 60). Log every fallback (`onFallback`) to the shift log.

### 3. `src/omega/checkpoints.ts`
The recipe-39 `checkpointSaver(dir)` and `readSavedCheckpoint(dir)`, in TypeScript,
with atomic temp-file + rename writes.

### 4. `src/omega/hunt-workflow.ts`: the **Hunt** workflow (Scout + Hunter), one per target
Built with `defineWorkflow`. Generate the steps programmatically:
`input` → `scout` (toolStep: clone fork into `workspaces/<target>`, install, detect framework, run once)
→ `rerun_001` … `rerun_<RERUNS>` (**one toolStep per rerun**, each runs the suite once with a JSON reporter
and returns per-test pass/fail; shuffled order on odd reruns if the framework supports it)
→ `tally` (toolStep: per-test pass/fail counts; flaky = passed ≥1 and failed ≥1)
→ `output`.
One step per rerun means a kill during rerun 43 resumes at rerun 43, and reruns 1 to 42 are never repeated.

### 5. `src/shift/supervisor.ts`: the shift loop
- `state/shift.json` (atomic writes): the job queue `[{ id, kind: "hunt"|"fix", target, test?, status }]`,
  shift start time, and the `SHIFT_HOURS` deadline.
- Each job has its own folder `state/jobs/<jobId>/` with `checkpoint.json`.
- On start: if `state/shift.json` exists, **resume** it. Any job `running` with a checkpoint is resumed via
  `runner.resume(...)`. A finished job is never re-run. Log `resumed job X at step Y`.
- After a hunt finishes, queue one `fix` job per flaky test it found (Phase 2 implements fix jobs; for now
  mark them `pending`).
- When all targets are hunted, queue a deeper pass (`RERUNS * 2`, shuffled) until the deadline. Never idle.
- `SIGINT`/`SIGTERM`: log `shift paused by operator` and exit. `kill -9` must also be safe (checkpoints already on disk).

### 6. Logging: `src/shift/log.ts`
`runs/<shift-id>/log.jsonl` + `log.md`. One line per Omega event you receive in `onEvent`
(step started/finished, checkpointed, resumed, fallback) plus supervisor events. ISO timestamps.

### 7. CLI
`npm run shift` → `node --env-file=.env --import tsx src/cli/shift.ts` (start **or** resume).
`npm run status` prints the queue and the current step of the running job.

### 8. Tests (vitest, temp dirs)
- A hunt workflow on `src/fixtures/flaky-sample` (a tiny node:test project with one deterministic
  and one randomly failing test) with `RERUNS=6` finds the flaky test.
- **Crash test**: spawn the shift in a child process, `SIGKILL` it once `rerun_003` is checkpointed,
  start again, and assert it finishes with reruns 1–3 not executed twice (count executions in a side file).

## Rules
- Use only the APIs above. If one behaves differently than described, read its source in
  `workspaces/omega-docs/packages/core/src/` instead of guessing, then tell me what differed.
- Keep functions small and TypeScript strict. `npm test` and `npm run lint` must pass.
- Don't commit. I will review first.
- Finish with a short summary: files added and removed, and how to run the crash test.

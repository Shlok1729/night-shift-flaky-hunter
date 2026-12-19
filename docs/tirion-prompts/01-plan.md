# Tirion prompt 01: plan the Night Shift Flaky Test Hunter

> Run in Tirion **Plan** mode: "Read docs/tirion-prompts/01-plan.md and write the plan."

## Goal

Build **Night Shift: Flaky Test Hunter**, a team of AI agents that runs overnight
without a human. It finds flaky tests (tests that pass sometimes and fail
sometimes with no code change) in real open-source JS/TS repos, gets Tirion to fix
them, proves each fix is stable, and opens a pull request only after the
SonarQube quality gate passes. It ends with an honest morning report.

## Hard requirements (hackathon rules)

1. **Runs on Omega.** Use `@future-agi/omega-core`, `@future-agi/omega-sdk`, and
   `@future-agi/omega-memory` from npm. Never install anything from the `@omega` scope.
   Reference: clone `https://github.com/future-agi/omega` (depth 1) into a temp folder
   **outside** this repo and read these cookbook recipes before you design anything:
   - `examples/cookbook/39-crash-safe-workflow` (durable checkpoints, survives SIGKILL)
   - `examples/cookbook/41-nightly-scheduled-agent` (nightly runs)
   - `examples/cookbook/45-triage-handoff-desk` (agents hand work to each other)
   - `examples/cookbook/46-planner-solver-verifier-team` (`defineTeam`)
   - `examples/cookbook/52-supervise-cli-subagents` (`CommandSubagentRunner`, `SubagentSupervisor`)
   Use the real APIs you find there. Do not invent Omega APIs.
2. **Pull-the-plug safe.** Every step is checkpointed to disk (`state/`). If the
   process is killed at any moment (`kill -9`, closed terminal) and started again,
   it carries on from the last saved step. **Finished work is never repeated.**
3. **Unattended for 6+ hours**, with a timestamped log of every step in `runs/`.
4. **SonarQube quality gate must stay green** on this repo: TypeScript strict
   mode, small functions, no duplicated code, no hard-coded secrets, unit tests.

## The crew (clear roles, explicit handoffs)

| Agent | Job | Uses LLM? |
|---|---|---|
| **Scout** | For each target in `targets.json`: clone our fork into `workspaces/<name>`, install deps, run the test suite once, record duration and test framework (jest / vitest / mocha / node:test). | No |
| **Hunter** | Rerun the suite N times (`RERUNS`, default 100) with a JSON reporter. Each rerun is its own checkpointed step (killed at rerun 43 means it resumes at 44). Records per-test pass/fail counts and failure messages. Later passes also run in shuffled order to catch order-dependent tests. A test is **flaky** if it both passed and failed. | No |
| **Analyst** | For each flaky test: read the test source and the failure messages, classify the cause (timing, test order, shared state, network, randomness, date/time, unknown), decide if it is **safe to fix automatically**, and write a short fix brief. | Yes (Omega model, `google:gemini-3.5-flash-lite`) |
| **Fixer** | Create a branch in the target workspace and hand the brief to **Tirion headless** as an Omega command-line subagent (recipe 52): `tirion --prompt @<brief-file> --build-base-model gemini-3.5-flash-lite --reasoning-effort low --access workspace --prompt-permission-mode fail-on-ask`, with cwd set to the target workspace and a timeout. Tirion may only touch the test file(s) and, if strictly needed, the smallest related source change. | Yes (via Tirion) |
| **Verifier** | Rerun the fixed test 50 times: it must pass **50/50**. Run the full suite once: no new failures. Then push the branch to **our fork** and open a PR **on the fork only (never upstream)**. Poll the SonarQube Cloud quality gate for that PR (`GET https://sonarcloud.io/api/qualitygates/project_status?projectKey=<key>&pullRequest=<n>`). Gate passed: label the PR `night-shift:ready`. Gate failed or 50/50 not reached: send it back to the Fixer **once** with the reason, then give up and record why. | No |
| **Reporter** | Writes the morning report (see below). | Optional, for a 3-line summary only |

Handoffs: Scout → Hunter → Analyst → Fixer → Verifier → (Fixer retry once) → Reporter.
A **supervisor** loop keeps the shift going until `SHIFT_HOURS` (default 6.5)
is up: when one target is done it moves to the next; when all targets are done it
starts a deeper pass (more reruns, shuffled order) instead of idling.

## Morning report (also entered for the Best Morning Report prize)

Write `runs/<run-id>/morning-report.md` and a single-file `morning-report.html`
dashboard. Keep it short, specific, and **honest about what went wrong**:

- headline: reruns done, flaky tests found, fixed (with "50/50 passes" proof), rejected and why
- every PR link with its SonarQube gate result
- crashes and restarts ("03:12 process stopped, 03:13 resumed at step X, nothing repeated")
- "Needs you": PRs to approve, tests that could not be fixed safely
- cost: model calls and Tirion runs used

## Logging

- `runs/<run-id>/log.jsonl`: one line per step: ISO timestamp, agent, step id, target, event, outcome, duration
- `runs/<run-id>/log.md`: the same, human-readable
- Log every process start, every resume (with the step it resumed from), and every handoff.

## Safety and robustness

- Gemini free tier: retry with exponential backoff on 429/5xx, and cap model calls per hour.
- Cap Tirion runs per night (`MAX_FIXES`, default 10). Time out every external command.
- Never push to or open PRs on upstream repos. Only our forks.
- Secrets only from `.env` (never committed). Provide `.env.example`:
  `GEMINI_API_KEY`, `SONAR_PROJECT_KEY_PREFIX`, `SHIFT_HOURS`, `RERUNS`, `MAX_FIXES`.
  GitHub access comes from the `gh` CLI login.

## Project shape

- Node 22+, TypeScript (strict), ESM. Vitest unit tests for the core logic:
  flakiness detection, checkpoint/resume, report generation.
- Scripts: `npm run shift` (start or resume), `npm run status`, `npm run report`, `npm test`, `npm run lint`.
- README: what the agents do, architecture diagram (mermaid), setup, how to run,
  and how to do the pull-the-plug test.

## Build in phases (plan all three, then stop for my approval)

1. **Phase 1:** skeleton, Omega durable workflow, Scout and Hunter, logs, and a working
   pull-the-plug resume. Include a tiny local fixture with a deliberately flaky test,
   **used only for unit tests**, so resume can be tested quickly.
2. **Phase 2:** Analyst, Fixer (Tirion subagent), Verifier (50x reruns, push to fork, PR, SonarQube gate).
3. **Phase 3:** Reporter (markdown and HTML morning report), supervisor deep-pass loop, README polish.

Ask me anything you need before finalizing the plan.

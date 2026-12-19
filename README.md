# Night Shift: Flaky Test Hunter

Overnight AI agents built on Omega to find flaky tests, repair them safely with Tirion, verify the fix, and leave an honest morning report.

## What it does

Night Shift runs a small crew:

- **Scout** clones a target, detects the test framework, and records the baseline.
- **Hunter** reruns the suite many times and checkpoints after every rerun.
- **Analyst** classifies the flake and decides whether an automatic fix is safe.
- **Fixer** hands a brief to Tirion in a constrained workspace.
- **Verifier** re-runs the repaired test, checks the full suite, and only marks the PR ready when the Sonar gate is green.
- **Reporter** writes the markdown and single-file HTML morning report.

## Architecture

```mermaid
flowchart LR
  A[targets.json] --> B[Supervisor]
  B --> C[Scout]
  C --> D[Hunter]
  D --> E[Analyst]
  E --> F[Fixer]
  F --> G[Verifier]
  G --> H[Reporter]
  H --> I[runs/<run-id>/morning-report.md]
  H --> J[runs/<run-id>/morning-report.html]
  D --> K[state/checkpoint.json]
  G --> K
```

## Project layout

- `src/core/` — state, logging, analysis, reporting, and workflow helpers
- `src/cli/` — command entry points
- `state/` — checkpointed run state
- `runs/` — JSONL logs and reports
- `workspaces/` — cloned target repos and local fixtures

## Setup

1. Install Node 22+.
2. Copy `.env.example` to `.env` and fill in what you need.
3. Install dependencies:

```bash
npm install
```

## Scripts

- `npm run shift` — start or resume a shift run
- `npm run status` — show the current state snapshot
- `npm run report` — generate a morning report
- `npm test` — run Vitest
- `npm run lint` — typecheck the project

## Environment variables

- `GEMINI_API_KEY`
- `SONAR_PROJECT_KEY_PREFIX`
- `SHIFT_HOURS`
- `RERUNS`
- `MAX_FIXES`
- `SONAR_TOKEN` — optional Bearer token for SonarCloud

## Morning report

The report is written in two forms under `runs/<run-id>/`:

- `morning-report.md`
- `morning-report.html`

The HTML version is a single self-contained file with inline CSS, no external JS, dark theme, and sections for:

1. Needs you
2. Headline numbers
3. Flaky-test table
4. Timeline
5. What went wrong
6. Cost

## Pull-the-plug test

Night Shift is designed to survive a kill and resume without repeating finished work.

A quick local check:

1. Start a shift.
2. Kill the process during the hunt.
3. Start it again.
4. Confirm the run resumes from the saved checkpoint and the completed reruns are not repeated.

## Notes

This repo currently contains the core scaffolding, checkpointing, fixture tests, report rendering, and the first pass of the supervision pipeline. The remaining work is the live Omega/Tirion/GitHub/Sonar integration around those helpers.

# Night Shift morning report

Shift `shift-9fd6062f-67f4-486f-af6c-c849ebd2ed45`, 2026-12-21T11:14:28.018Z to 2026-12-21T13:26:18.719Z (UTC).

> While you were away, Night Shift ran 300 full test suites (354,900 test executions) in 2.2 hours, caught 0 flaky tests, and opened 0 pull requests.

## What the hunters found

### undici

150 full runs of 1811 tests.

No test failed in some runs and passed in others. Nothing to fix here, which is also good news.

### pino

150 full runs of 555 tests.

No test failed in some runs and passed in others. Nothing to fix here, which is also good news.

## What the fixers did

No fix jobs ran: there was no flaky test to fix.

## Bumps in the night

- Restarted after an interruption: 2026-12-21T11:18:44.881Z resumed job hunt-undici-d1 at step rerun_007 (the interrupted step ran again; finished steps did not).
- Job `hunt-undici-d4` failed: hunt job hunt-undici-d4 failed: {"error":"Workflow exceeded max supersteps: 64"}
- Job `hunt-pino-d4` failed: hunt job hunt-pino-d4 failed: {"error":"Workflow exceeded max supersteps: 64"}

## Ground rules this shift kept

- Pull requests only on our own forks, never upstream; nothing was merged by the agent.
- Any fix is made by Tirion (headless), launched by Omega, and must pass a guard: only the flaky test's file, no skips, no deleted assertions.
- Every number above comes from the run files in `state/jobs/` and the log in this folder.

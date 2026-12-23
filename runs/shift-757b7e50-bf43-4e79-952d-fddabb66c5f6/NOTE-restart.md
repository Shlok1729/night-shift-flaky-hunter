# Unplanned restart during this shift

At 2026-12-23 06:34 UTC (12:04 IST) the Mac froze and its watchdog restarted it (`Boot faults: wdog`
in `/Library/Logs/DiagnosticReports/ResetCounter-2026-12-23-120456.diag`).

Before that, runs 4, 5 and 6 of `hunt-undici-d1` each hit the 5-minute run limit (runs 5 and 6
reported 0 tests). Likely cause: with `--test-concurrency=30` on a fanless MacBook Air, per-file test
processes left over after a timed-out run kept running and piled up.

Changes made before resuming (same shift, same state, same deadline):
- each suite run now starts in its own process group, and the whole group is killed after the run;
- `--test-concurrency` lowered from 30 to 16, in `targets.json` and in the saved shift state and
  checkpoint (a settings change only; no result was edited).

The shift then resumed from its checkpoint at the interrupted step (`rerun_007`).

What actually happened on resume (06:41 UTC): the supervisor resumed `hunt-undici-d1` at `rerun_007`,
and Omega refused the checkpoint: "The workflow graph changed since this checkpoint was written."
Changing `--test-concurrency` in the saved state changed the workflow itself (the test arguments are
part of each step), and Omega does not resume a different workflow from an old checkpoint. The
supervisor marked the job failed and continued with `hunt-pino-d1`; undici is hunted again in the
next round. The 7 undici runs from before the freeze stay in `state/jobs/hunt-undici-d1/runs/`.

Lesson: do not edit a running shift's saved workflow inputs; change settings between shifts.

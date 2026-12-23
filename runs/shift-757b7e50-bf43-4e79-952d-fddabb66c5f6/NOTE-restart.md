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

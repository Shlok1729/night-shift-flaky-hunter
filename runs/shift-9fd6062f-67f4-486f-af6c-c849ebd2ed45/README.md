# First shift attempt (2026-12-21, ended early)

Started 2026-12-21T11:14Z, planned 6.5 h, stopped after 2 h 12 min:

- 150 full-suite runs of undici (1,811 tests each) and 150 of pino (555 tests each): **0 failures**.
  On a quiet machine with Node's default test concurrency, neither suite showed a flaky test.
- Round 4 (96 reruns per target) failed with `Workflow exceeded max supersteps: 64` (Omega's default
  limit; one superstep per step). With both round-4 jobs failed and nothing pending, the supervisor
  ended the shift early.

Fixed before the next shift: the runners allow 1000 supersteps, and a round whose jobs failed no
longer stops the next round. Targets now run with `--test-concurrency=30` (CI-like contention); a
3-run check under that setting showed a real timing flake in undici (`h2c-client.js`).

`final-state.json` is the supervisor state at the end of this attempt.

## Pull-the-plug test (recorded)

During this shift the process was killed mid-run and started again. `log.md` line 37 shows the
supervisor picking it up: `resumed job hunt-undici-d1 at step rerun_007`. Runs 000 to 006 were
already saved in the job's checkpoint and were not run again; only the interrupted step ran again.
The demo video shows this recording.

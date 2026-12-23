# Night Shift morning report

Shift `shift-757b7e50-bf43-4e79-952d-fddabb66c5f6`, 2026-12-23T06:16:58.586Z to 2026-12-23T13:10:31.674Z (UTC).

> While you were away, Night Shift ran 865 full test suites (1,078,963 test executions) in 6.9 hours, caught 3 flaky tests, and opened 2 pull requests.

## What the hunters found

### undici

479 full runs of 1811 tests, 7 stopped by the 5-minute run limit.

| Test | Failed | Rate | What it said |
|---|---|---|---|
| `test/cancel-unused-connect.js::h1, connectTimeout undefined: a connection attempt whose only request was aborted is destroyed` | 3 of 479 | 0.6% | still pending after 2000ms |
| `test/https.js::https get with tls opts ip` | 1 of 479 | 0.2% | test timed out after 180000ms |

### pino

386 full runs of 555 tests.

| Test | Failed | Rate | What it said |
|---|---|---|---|
| `test/transport/sync-true.test.js::thread-stream sync true should log synchronously` | 2 of 386 | 0.5% | 2 == 6 |

## What the fixers did

### `test/https.js::https get with tls opts ip`

**Result:** fixed and verified, PR open, the shift got no SonarQube verdict.
**Analyst's diagnosis:** network. The test timed out after 180000ms while connecting to a locally bound HTTPS server using an IP address (127.0.0.1) with TLS options, which can occasionally experience loopback connection stalls or port binding delays under heavy concurrent test loads.
**Failure rate in the hunt round that caught it:** 1.0%.
**Chance the verify runs were clean by luck:** 73.3%.
**Why it stopped:** sonar status 404 (the shift asked before SonarCloud had analyzed the PR)
**SonarQube gate on the PR, checked when this report was written (2026-12-23T14:28:58.804Z):** OK
**Pull request:** https://github.com/Shlok1729/undici/pull/1

### `test/transport/sync-true.test.js::thread-stream sync true should log synchronously`

**Result:** fixed and verified, PR open, the shift got no SonarQube verdict.
**Analyst's diagnosis:** timing. The test writes 6 log messages synchronously using pino with a thread-stream transport, then immediately enters a tight `while` loop reading the destination file from disk. The assertion `assert.equal(flushData.length, 6)` fails with `2 == 6`, indicating that the loop broke out early when only 2 out of the 6 log lines had been flushed to disk because file I/O and worker thread writes are asynchronous or batched at the OS level.
**Failure rate in the hunt round that caught it:** 1.0%.
**Chance the verify runs were clean by luck:** 74.2%.
**Why it stopped:** sonar status 404 (the shift asked before SonarCloud had analyzed the PR)
**SonarQube gate on the PR, checked when this report was written (2026-12-23T14:28:59.404Z):** OK
**Pull request:** https://github.com/Shlok1729/pino/pull/1

## Bumps in the night

- Restarted after an interruption: 2026-12-23T06:41:33.378Z resumed job hunt-undici-d1 at step rerun_007 (the interrupted step ran again; finished steps did not).
- Job `hunt-undici-d1` failed: The workflow graph changed since this checkpoint was written. Resume with allowGraphChange: true to run it under the new graph.

## Ground rules this shift kept

- Pull requests only on our own forks, never upstream; nothing was merged by the agent.
- Any fix is made by Tirion (headless), launched by Omega, and must pass a guard: only the flaky test's file, no skips, no deleted assertions.
- Every number above comes from the run files in `state/jobs/` and the log in this folder.

# Guard rejects a cheating fix (real run, 2026-12-20)

A real end-to-end run of the fix workflow on the bundled flaky fixture
(`src/fixtures/flaky-sample`, REPRO_RUNS=4, VERIFY_RUNS=5):

1. reproduce: the target test failed in 2 of 4 full-suite runs (repro rate 0.5)
2. analyst (Omega agent, Gemini Flash Lite): cause `randomness`, correctly pointing at the odd/even seed check
3. fixer (Tirion headless, `gemini-3-flash-preview`, launched by Omega's `CommandSubagentRunner`):
   added an early `return` so the failing assertion never runs, with comments claiming it keeps the test's intent
4. guard: **rejected** — `diff removes an assertion`. No verify runs, no branch push, no PR.

Files: `fixer-prompt.md` (what Tirion was told), `tirion-diff.patch` (what it did),
`tirion-fixer-run.jsonl` (Tirion's raw jsonl event stream, as captured by the subagent runner).

An earlier run the same day showed the fixer committing its own change, which hid it from a plain
`git diff`; the guard now diffs against the commit recorded before the fixer ran.

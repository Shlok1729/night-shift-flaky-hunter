# Fixer prompt

Test id: flaky.test.mjs::randomly failing test
Test file: flaky.test.mjs
Workspace: /private/tmp/claude-501/s/797679806728/scratchpad/livefix/ws/fix-live-fixture
Repro rate: 0.5

Failure messages:
- Expected values to be strictly equal:

1 !== 2


Analyst result:
- cause: randomness
- evidence: The test checks shouldFail(process.env.FLAKY_SAMPLE_SEED) which depends on an environment variable controlling the seed, and explicitly asserts 1 === 2 conditionally based on whether the seed number is odd, causing intermittent failures.
- plan: Stabilize the test by ensuring FLAKY_SAMPLE_SEED or shouldFail is mocked or set to a deterministic even number (or 0) so that shouldFail never returns true during test execution.

Rules:
- edit ONLY the test file
- never skip, delete, .only, todo, or comment out assertions
- never just raise a timeout/threshold without explaining why in a code comment
- keep the test's intent
- do not commit, stash or reset: leave your change in the working tree

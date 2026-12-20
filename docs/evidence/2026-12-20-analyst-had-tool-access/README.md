# The analyst agent could call workflow tools (found in a real run, fixed)

Dress rehearsal on the undici fork, test `test/cancel-unused-connect.js::h2, connectTimeout undefined: …`:

- reproduce: the test failed in 3 of 12 full-suite runs ("still pending after 2000ms").
- analyst step took 7.5 minutes instead of seconds. Cause: the analyst agent was defined without a
  `tools` key. In Omega, a lone agent in a workflow is then offered every registered tool, and the
  model called `fix_prepare` (cloning into `/private/tmp/workspace/fix-analyst-prompt`) and
  `fix_fixer` (starting Tirion there).
- Checked afterwards: no branch was pushed and no PR was opened on any repo. The stray clone was deleted.

Fixes in the same commit:
- the analyst is defined with `tools: []`: it reads and answers, nothing else;
- `fix_publish` refuses any repo that GitHub does not report as a fork (the `Shlok1729/` prefix check
  alone would have accepted this project's own repo).

The same run also showed the fixer failing because Gemini 3 Flash's free tier allows 20 requests a
day, and the guard then rejected `package-lock.json` (changed by `npm install`, not by the fixer).
Now: the fixer tries a chain of models (`FIXER_CHAIN`), a run with no change ends as `fixer-failed`,
and files changed by setup are recorded with their hash and ignored unless the fixer touches them.

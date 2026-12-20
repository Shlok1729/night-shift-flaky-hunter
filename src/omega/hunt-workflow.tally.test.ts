import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { tallyRuns } from './hunt-workflow.js';

describe('hunt tally', () => {
  it('keeps flaky tests separate from always failing tests and preserves up to three messages', () => {
    const root = mkdtempSync(join(tmpdir(), 'night-shift-hunt-tally-'));
    const jobStateDir = join(root, 'state', 'jobs', 'hunt-fixture-d1');
    const runsDir = join(jobStateDir, 'runs');
    mkdirSync(runsDir, { recursive: true });
    const run1 = join(runsDir, 'rerun_001.json');
    const run2 = join(runsDir, 'rerun_002.json');
    const run3 = join(runsDir, 'rerun_003.json');
    writeFileSync(run1, JSON.stringify({ rerunIndex: 1, passed: 1, failed: 2, total: 3, failedTests: [{ id: 'a.test.js::flaky', message: 'first' }, { id: 'b.test.js::always', message: 'boom-1' }] }));
    writeFileSync(run2, JSON.stringify({ rerunIndex: 2, passed: 1, failed: 2, total: 3, failedTests: [{ id: 'a.test.js::flaky', message: 'second' }, { id: 'b.test.js::always', message: 'boom-2' }] }));
    writeFileSync(run3, JSON.stringify({ rerunIndex: 3, passed: 2, failed: 1, total: 3, failedTests: [{ id: 'b.test.js::always', message: 'boom-3' }] }));
    const summary = tallyRuns({ jobStateDir, runs: { run1, run2, run3 } });
    expect(summary.flakyTests).toEqual([{ id: 'a.test.js::flaky', failed: 2, runs: 3, messages: ['first', 'second'] }]);
    expect(summary.alwaysFailing).toEqual(['b.test.js::always']);
  });
});

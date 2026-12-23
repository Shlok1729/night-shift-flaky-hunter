import { describe, expect, it } from 'vitest';
import { renderHtml, renderMarkdown, targetFact } from './morning-report.js';

const run = (index: number, failed: string[]) => ({
  rerunIndex: index,
  passed: 3 - failed.length,
  failed: failed.length,
  total: 3,
  failedTests: failed.map((id) => ({ id, message: `${id} broke` }))
});

describe('morning report', () => {
  it('counts a test as flaky only when it both failed and passed, and ignores empty runs', () => {
    const fact = targetFact('demo', [
      run(1, ['a.js::flaky', 'a.js::always']),
      run(2, ['a.js::always']),
      { ...run(3, []), total: 0, timedOut: true },
      run(4, ['a.js::always', 'a.js::a.js'])
    ]);
    expect(fact.runs).toBe(3);
    expect(fact.timedOutRuns).toBe(1);
    expect(fact.flaky).toEqual([{ id: 'a.js::flaky', failed: 1, runs: 3, messages: ['a.js::flaky broke'] }]);
  });

  it('renders the numbers it was given and escapes them in HTML', () => {
    const markdown = renderMarkdown({
      shiftId: 'shift-1',
      startedAt: '2026-12-23T06:00:00.000Z',
      endedAt: '2026-12-23T12:30:00.000Z',
      hours: 6.5,
      targets: [targetFact('demo', [run(1, ['a.js::<flaky>']), run(2, [])])],
      fixes: [{ jobId: 'fix-1', target: 'demo', test: 'a.js::<flaky>', status: 'completed', outcome: { outcome: 'rejected-by-guard', reason: 'diff removes an assertion' } }],
      resumes: [],
      failedJobs: [],
      fallbacks: 0
    });
    expect(markdown).toContain('ran 2 full test suites (6 test executions) in 6.5 hours, caught 1 flaky test');
    expect(markdown).toContain('the guard rejected Tirion');
    const html = renderHtml(markdown);
    expect(html).toContain('&lt;flaky&gt;');
    expect(html).not.toContain('<flaky>');
    expect(html).toContain('<table>');
  });
});

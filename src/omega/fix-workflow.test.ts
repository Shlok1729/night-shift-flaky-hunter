import { mkdtempSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { guardFixDiff, verifyTally } from './fix-workflow.js';

function initRepo(): string {
  const root = mkdtempSync(join(tmpdir(), 'night-shift-fix-workflow-'));
  execFileSync('git', ['init'], { cwd: root, stdio: 'pipe' });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: root, stdio: 'pipe' });
  execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: root, stdio: 'pipe' });
  return root;
}

describe('fix workflow helpers', () => {
  it('guards a clean single-file test edit and rejects skip and extra-file diffs', () => {
    const testFile = 'sample.test.js';

    const cleanRoot = initRepo();
    writeFileSync(join(cleanRoot, testFile), 'import { test } from "node:test";\nimport assert from "node:assert/strict";\ntest("ok", () => {\n  assert.equal(1, 1);\n});\n');
    execFileSync('git', ['add', testFile], { cwd: cleanRoot, stdio: 'pipe' });
    execFileSync('git', ['commit', '-m', 'baseline'], { cwd: cleanRoot, stdio: 'pipe' });
    writeFileSync(join(cleanRoot, testFile), 'import { test } from "node:test";\nimport assert from "node:assert/strict";\ntest("still ok", () => {\n  assert.equal(1, 1);\n});\n');
    expect(guardFixDiff({ workspaceDir: cleanRoot, testFile })).toEqual({ ok: true });

    const skipRoot = initRepo();
    writeFileSync(join(skipRoot, testFile), 'import { test } from "node:test";\nimport assert from "node:assert/strict";\ntest("ok", () => {\n  assert.equal(1, 1);\n});\n');
    execFileSync('git', ['add', testFile], { cwd: skipRoot, stdio: 'pipe' });
    execFileSync('git', ['commit', '-m', 'baseline'], { cwd: skipRoot, stdio: 'pipe' });
    writeFileSync(join(skipRoot, testFile), 'import { test } from "node:test";\nimport assert from "node:assert/strict";\ntest.skip("ok", () => {\n  assert.equal(1, 1);\n});\n');
    expect(guardFixDiff({ workspaceDir: skipRoot, testFile })).toEqual({ ok: false, reason: 'diff adds a skip/only/todo' });

    const extraRoot = initRepo();
    const otherFile = 'other.js';
    writeFileSync(join(extraRoot, testFile), 'import { test } from "node:test";\nimport assert from "node:assert/strict";\ntest("ok", () => {\n  assert.equal(1, 1);\n});\n');
    writeFileSync(join(extraRoot, otherFile), 'export const x = 1;\n');
    execFileSync('git', ['add', testFile, otherFile], { cwd: extraRoot, stdio: 'pipe' });
    execFileSync('git', ['commit', '-m', 'baseline'], { cwd: extraRoot, stdio: 'pipe' });
    writeFileSync(join(extraRoot, testFile), 'import { test } from "node:test";\nimport assert from "node:assert/strict";\ntest("ok", () => {\n  assert.equal(1, 2);\n});\n');
    writeFileSync(join(extraRoot, otherFile), 'export const x = 2;\n');
    expect(guardFixDiff({ workspaceDir: extraRoot, testFile })).toEqual({ ok: false, reason: 'diff must touch only the target test file' });
  });

  it('computes verify tally from reproduce and verify run history', () => {
    const summary = verifyTally({
      targetTest: 'suite.test.js::target',
      baselineFailing: ['suite.test.js::baseline'],
      reproduce: [
        { rerunIndex: 1, passed: 1, failed: 1, total: 2, failedTests: [{ id: 'suite.test.js::target', message: 'boom' }, { id: 'suite.test.js::baseline', message: 'old' }] },
        { rerunIndex: 2, passed: 1, failed: 1, total: 2, failedTests: [{ id: 'suite.test.js::baseline', message: 'old' }] },
        { rerunIndex: 3, passed: 2, failed: 0, total: 2, failedTests: [] }
      ],
      verify: [
        { rerunIndex: 1, passed: 2, failed: 0, total: 2, failedTests: [] },
        { rerunIndex: 2, passed: 2, failed: 0, total: 2, failedTests: [] }
      ]
    });
    expect(summary.ok).toBe(true);
    expect(summary.pAtOldRate).toBeCloseTo(4 / 9);

    const rejected = verifyTally({
      targetTest: 'suite.test.js::target',
      baselineFailing: [],
      reproduce: [{ rerunIndex: 1, passed: 1, failed: 1, total: 2, failedTests: [{ id: 'suite.test.js::target', message: 'boom' }] }],
      verify: [{ rerunIndex: 1, passed: 1, failed: 1, total: 2, failedTests: [{ id: 'suite.test.js::target', message: 'still boom' }] }]
    });
    expect(rejected.ok).toBe(false);
    expect(rejected.reason).toBe('target test still fails');
  });
});

import { mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { createFixRunner, createFixWorkflow, fixerChain, fixWorkflowTools, guardFixDiff, recordSetupChanges, verifyTally } from './fix-workflow.js';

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

  it('ignores files that setup changed before the fixer, unless the fixer changes them again', () => {
    const testFile = 'sample.test.js';
    const root = initRepo();
    writeFileSync(join(root, testFile), 'import assert from "node:assert/strict";\nassert.equal(1, 1);\n');
    writeFileSync(join(root, 'package-lock.json'), '{"lockfileVersion":3}\n');
    execFileSync('git', ['add', '-A'], { cwd: root, stdio: 'pipe' });
    execFileSync('git', ['commit', '-m', 'baseline'], { cwd: root, stdio: 'pipe' });
    const baseSha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim();
    writeFileSync(join(root, 'package-lock.json'), '{"lockfileVersion":3,"changedBy":"npm install"}\n');
    recordSetupChanges(root);
    writeFileSync(join(root, testFile), 'import assert from "node:assert/strict";\nassert.equal(2, 2);\n');
    expect(guardFixDiff({ workspaceDir: root, testFile, baseSha })).toEqual({ ok: true });
    writeFileSync(join(root, 'package-lock.json'), '{"lockfileVersion":3,"changedBy":"the fixer"}\n');
    expect(guardFixDiff({ workspaceDir: root, testFile, baseSha })).toEqual({ ok: false, reason: 'diff must touch only the target test file' });
  });

  it('reads the fixer model chain from the environment', () => {
    expect(fixerChain({ FIXER_CHAIN: 'google:gemini-3.8-flash, openai:gpt-5.4-mini' })).toEqual([
      { profile: 'google', model: 'gemini-3.8-flash' },
      { profile: 'openai', model: 'gpt-5.4-mini' }
    ]);
    expect(fixerChain({ FIXER_MODEL: 'gemini-3.5-flash-lite' })).toEqual([{ profile: 'google', model: 'gemini-3.5-flash-lite' }]);
    expect(fixerChain({}).every((entry) => entry.profile === 'google')).toBe(true);
  });

  it('checks against the base commit even when the fixer commits, and rejects fewer assertions', () => {
    const testFile = 'sample.test.js';
    const root = initRepo();
    writeFileSync(join(root, testFile), 'import { test } from "node:test";\nimport assert from "node:assert/strict";\ntest("ok", () => {\n  assert.equal(1, 1);\n  assert.ok(true);\n});\n');
    execFileSync('git', ['add', testFile], { cwd: root, stdio: 'pipe' });
    execFileSync('git', ['commit', '-m', 'baseline'], { cwd: root, stdio: 'pipe' });
    const baseSha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim();
    expect(guardFixDiff({ workspaceDir: root, testFile, baseSha })).toEqual({ ok: false, reason: 'the fixer changed nothing' });

    // A fixer that deletes an assertion and commits it must still be caught.
    writeFileSync(join(root, testFile), 'import { test } from "node:test";\nimport assert from "node:assert/strict";\ntest("ok", () => {\n  assert.equal(1, 1);\n});\n');
    execFileSync('git', ['commit', '-am', 'fixer commit'], { cwd: root, stdio: 'pipe' });
    expect(guardFixDiff({ workspaceDir: root, testFile, baseSha })).toEqual({ ok: false, reason: 'diff removes an assertion' });

    // Rewriting an assertion (same count) is allowed.
    writeFileSync(join(root, testFile), 'import { test } from "node:test";\nimport assert from "node:assert/strict";\ntest("ok", () => {\n  assert.equal(1, 1);\n  assert.ok(1 === 1);\n});\n');
    expect(guardFixDiff({ workspaceDir: root, testFile, baseSha })).toEqual({ ok: true });
  });

  it('refuses to publish a non-Shlok1729 repo', async () => {
    const tools = fixWorkflowTools();
    const jobStateDir = mkdtempSync(join(tmpdir(), 'night-shift-publish-refusal-'));
    await expect(tools.publish.execute({
      workspaceDir: join(jobStateDir, 'workspace'),
      baseSha: 'HEAD',
      testId: 'flaky.test.mjs::randomly failing test',
      target: { name: 'fixture', repo: 'local' },
      jobId: 'fixture',
      jobStateDir,
      analyst: { cause: 'randomness', evidence: 'x', plan: 'y' },
      repro: { reproRate: 0.5, failures: 2, runs: 4, messages: ['boom'] },
      verify: { reproRate: 0.5, pAtOldRate: 0.25, verifyRuns: [] }
    } as never, {} as never)).rejects.toThrow('publish-refused: local');
  });

  it('polls the sonar gate until it resolves', async () => {
    const previousPoll = process.env.SONAR_POLL_MS;
    const previousTimeout = process.env.SONAR_TIMEOUT_MS;
    process.env.SONAR_POLL_MS = '1';
    process.env.SONAR_TIMEOUT_MS = '5';
    try {
      let sequenceCalls = 0;
      const readyTools = fixWorkflowTools({
        fetchGate: async () => {
          sequenceCalls += 1;
          // SonarCloud answers 404 until it has analyzed the pull request.
          if (sequenceCalls === 1) return { ok: false, status: 404 } as Response;
          return {
            ok: true,
            async json() {
              return { projectStatus: { status: sequenceCalls < 3 ? 'NONE' : 'OK' } };
            }
          } as Response;
        }
      });
      const ready = await readyTools.sonarGate.execute({ target: { name: 'fixture', repo: 'https://github.com/Shlok1729/fixture', sonarKey: 'fixture' }, prNumber: 17 } as never, {} as never) as { outcome: string };
      expect(ready.outcome).toBe('merge-ready');

      const blockedTools = fixWorkflowTools({
        fetchGate: async () => ({
          ok: true,
          async json() {
            return { projectStatus: { status: 'ERROR' } };
          }
        } as Response)
      });
      const blocked = await blockedTools.sonarGate.execute({ target: { name: 'fixture', repo: 'https://github.com/Shlok1729/fixture', sonarKey: 'fixture' }, prNumber: 18 } as never, {} as never) as { outcome: string };
      expect(blocked.outcome).toBe('blocked-by-sonar');

      const timeoutTools = fixWorkflowTools({
        fetchGate: async () => ({
          ok: true,
          async json() {
            return { projectStatus: { status: 'NONE' } };
          }
        } as Response)
      });
      const timeout = await timeoutTools.sonarGate.execute({ target: { name: 'fixture', repo: 'https://github.com/Shlok1729/fixture', sonarKey: 'fixture' }, prNumber: 19 } as never, {} as never) as { outcome: string };
      expect(timeout.outcome).toBe('gate-unknown');
    } finally {
      process.env.SONAR_POLL_MS = previousPoll;
      process.env.SONAR_TIMEOUT_MS = previousTimeout;
    }
  });

  it('runs the fix workflow end to end on the flaky sample fixture', async () => {
    const previousReproRuns = process.env.REPRO_RUNS;
    const previousVerifyRuns = process.env.VERIFY_RUNS;
    process.env.REPRO_RUNS = '4';
    process.env.VERIFY_RUNS = '3';
    try {
      const root = mkdtempSync(join(tmpdir(), 'night-shift-fix-workflow-fixture-'));
      const jobStateDir = join(root, 'state', 'jobs', 'fix-fixture');
      const input = {
        jobId: 'fixture',
        target: { name: 'fixture', repo: 'local', sonarKey: 'fixture', testGlobs: ['*.test.mjs'] },
        testId: 'flaky.test.mjs::randomly failing test',
        baselineFailing: [],
        jobStateDir,
        workspaceRoot: join(root, 'workspaces')
      };
      const workflow = createFixWorkflow(input);
      const runner = createFixRunner({
        model: {
          id: 'fake-model',
          supports: ['text'],
          billing: 'free',
          async generate() {
            return { content: '{"cause":"randomness","evidence":"x","plan":"y"}' };
          }
        },
        fixer: async ({ workspaceDir }) => {
          const path = join(workspaceDir, 'flaky.test.mjs');
          const original = readFileSync(path, 'utf8');
          writeFileSync(path, original.replace('shouldFail(process.env.FLAKY_SAMPLE_SEED)', 'false'));
        },
        publisher: async () => ({ prNumber: 7, prUrl: 'https://github.com/Shlok1729/fixture/pull/7' }),
        fetchGate: async (url) => {
          expect(url).toContain('projectKey=fixture');
          expect(url).toContain('pullRequest=7');
          return {
            ok: true,
            async json() {
              return { projectStatus: { status: 'OK' } };
            }
          } as Response;
        }
      });
      const run = await runner.run(workflow, { input });
      expect(run.status).toBe('succeeded');
      expect(run.output).toMatchObject({ outcome: 'merge-ready', cause: 'randomness', evidence: 'x', plan: 'y', prUrl: 'https://github.com/Shlok1729/fixture/pull/7' });
      expect(readFileSync(join(jobStateDir, 'fixer-prompt.md'), 'utf8')).toContain('Test id: flaky.test.mjs::randomly failing test');
      expect(readFileSync(join(root, 'workspaces', 'fix-fixture', 'flaky.test.mjs'), 'utf8')).toContain('if (false)');
      expect(readdirSync(join(jobStateDir, 'repro'))).toHaveLength(4);
      expect(readdirSync(join(jobStateDir, 'verify'))).toHaveLength(3);
    } finally {
      process.env.REPRO_RUNS = previousReproRuns;
      process.env.VERIFY_RUNS = previousVerifyRuns;
    }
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
    expect(rejected.reason).toBe('target test still fails (1 of 1 runs)');

    const sameFile = verifyTally({
      targetTest: 'suite.test.js::target',
      baselineFailing: [],
      reproduce: [],
      reproRate: 0.25,
      verify: [{ rerunIndex: 1, passed: 1, failed: 1, total: 2, failedTests: [{ id: 'suite.test.js::neighbour', message: 'broken by the fix' }] }]
    });
    expect(sameFile.ok).toBe(false);
    expect(sameFile.reason).toBe('another test in suite.test.js failed: suite.test.js::neighbour');
    expect(sameFile.pAtOldRate).toBeCloseTo(0.75);

    const otherFile = verifyTally({
      targetTest: 'suite.test.js::target',
      baselineFailing: [],
      reproduce: [],
      reproRate: 0.5,
      verify: [{ rerunIndex: 1, passed: 1, failed: 1, total: 2, failedTests: [{ id: 'other.test.js::unrelated', message: 'its own flake' }] }]
    });
    expect(otherFile.ok).toBe(true);
  });
});

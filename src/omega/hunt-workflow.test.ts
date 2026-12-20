import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { createHuntWorkflow, createHuntRunner } from './hunt-workflow.js';

function parseLines(path: string): Array<Record<string, unknown>> {
  return readFileSync(path, 'utf8').trim().split('\n').filter(Boolean).map((line) => JSON.parse(line) as Record<string, unknown>);
}

describe('hunt workflow', () => {
  it('finds the flaky test in the flaky sample project', async () => {
    const root = mkdtempSync(join(tmpdir(), 'night-shift-hunt-'));
    const workflow = createHuntWorkflow({ name: 'fixture', repo: 'local', testGlobs: ['*.test.mjs'] }, 6);
    const runner = createHuntRunner();
    const run = await runner.run(workflow, {
      input: {
        target: { name: 'fixture', repo: 'local', testGlobs: ['*.test.mjs'] },
        workspaceRoot: join(root, 'workspaces'),
        executionLogPath: join(root, 'state', 'jobs', 'hunt-fixture-d1', 'executions.jsonl'),
        jobStateDir: join(root, 'state', 'jobs', 'hunt-fixture-d1')
      }
    });
    expect(run.status).toBe('succeeded');
    const output = run.output as { flakyTests: Array<{ id: string }> };
    expect(output.flakyTests.map((entry) => entry.id)).toContain('flaky.test.mjs::randomly failing test');
    const executions = parseLines(join(root, 'state', 'jobs', 'hunt-fixture-d1', 'executions.jsonl'));
    expect(executions.map((entry) => entry.rerunIndex)).toEqual([0, 1, 2, 3, 4, 5, 6]);
  });
});

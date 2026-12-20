import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createHuntRunner, createHuntWorkflow } from './hunt-workflow.js';

const previousTimeout = process.env.RUN_TIMEOUT_MS;

afterEach(() => {
  if (previousTimeout === undefined) delete process.env.RUN_TIMEOUT_MS;
  else process.env.RUN_TIMEOUT_MS = previousTimeout;
});

describe('hunt run timeout', () => {
  it('stops a suite run whose test file hangs and marks it timed out', async () => {
    const root = mkdtempSync(join(tmpdir(), 'night-shift-hang-'));
    const project = join(root, 'project');
    mkdirSync(project);
    writeFileSync(join(project, 'package.json'), '{"name":"hang","version":"1.0.0"}\n');
    writeFileSync(
      join(project, 'hang.test.mjs'),
      "import test from 'node:test';\nimport net from 'node:net';\ntest('hangs forever', async () => { net.createServer().listen(0); await new Promise(() => {}); });\n"
    );
    process.env.RUN_TIMEOUT_MS = '3000';
    const target = { name: 'hang', repo: project, testGlobs: ['*.test.mjs'] };
    const jobStateDir = join(root, 'state');
    const started = Date.now();
    const run = await createHuntRunner().run(createHuntWorkflow(target, 1), {
      input: { target, workspaceRoot: join(root, 'workspaces'), executionLogPath: join(jobStateDir, 'executions.jsonl'), jobStateDir }
    });
    expect(run.status).toBe('succeeded');
    expect(Date.now() - started).toBeLessThan(20_000);
    const record = JSON.parse(readFileSync(join(jobStateDir, 'runs', 'rerun_001.json'), 'utf8')) as { timedOut?: boolean };
    expect(record.timedOut).toBe(true);
  }, 30_000);
});

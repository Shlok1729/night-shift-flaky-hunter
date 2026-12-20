import { existsSync, readFileSync, rmSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { describe, expect, it } from 'vitest';

function waitForCheckpoint(path: string, testName: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const started = Date.now();
    const timer = setInterval(() => {
      if (Date.now() - started > 30_000) {
        clearInterval(timer);
        reject(new Error(`timed out waiting for ${testName}`));
        return;
      }
      if (!existsSync(path)) return;
      const text = readFileSync(path, 'utf8');
      if (text.includes(testName)) {
        clearInterval(timer);
        resolve();
      }
    }, 50);
  });
}

describe('shift supervisor', () => {
  it('marks a missing clone as failed and still starts the next job', async () => {
    const repoRoot = process.cwd();
    const root = mkdtempSync(join(tmpdir(), 'night-shift-supervisor-clone-failure-'));
    writeFileSync(join(root, 'targets.json'), JSON.stringify([
      { name: 'missing', repo: join(root, 'does-not-exist') },
      { name: 'fixture', repo: 'local', testGlobs: ['*.test.mjs'] }
    ], null, 2));
    const checkpoint = join(root, 'state', 'jobs', 'hunt-fixture-d1', 'checkpoint.json');
    const statePath = join(root, 'state', 'shift.json');
    const script = join(repoRoot, 'src/cli/shift.ts');
    const tsxLoader = join(repoRoot, 'node_modules/tsx/dist/loader.mjs');
    const run = spawn(process.execPath, ['--import', tsxLoader, script], {
      cwd: root,
      env: {
        ...process.env,
        RERUNS: '1',
        SHIFT_HOURS: '0.01',
        MAX_MODEL_CALLS_PER_HOUR: '60'
      },
      stdio: 'ignore'
    });
    await waitForCheckpoint(checkpoint, 'rerun_001');
    run.kill('SIGKILL');
    await new Promise<void>((resolve) => run.once('exit', () => resolve()));
    const state = JSON.parse(readFileSync(statePath, 'utf8')) as { queue: Array<{ id: string; kind: string; status: string }> };
    expect(state.queue.find((job) => job.id === 'hunt-missing-d1')).toMatchObject({ kind: 'hunt', status: 'failed' });
    expect(state.queue.some((job) => job.id === 'hunt-fixture-d1' && job.status !== 'pending')).toBe(true);
    rmSync(root, { recursive: true, force: true });
  }, 60_000);

  it('resumes after SIGKILL without repeating completed reruns', async () => {
    const repoRoot = process.cwd();
    const root = mkdtempSync(join(tmpdir(), 'night-shift-supervisor-'));
    const checkpoint = join(root, 'state', 'jobs', 'hunt-fixture-d1', 'checkpoint.json');
    const executions = join(root, 'state', 'jobs', 'hunt-fixture-d1', 'executions.jsonl');
    const script = join(repoRoot, 'src/cli/shift.ts');
    const tsxLoader = join(repoRoot, 'node_modules/tsx/dist/loader.mjs');
    const run = spawn(process.execPath, ['--import', tsxLoader, script], {
      cwd: root,
      env: {
        ...process.env,
        RERUNS: '6',
        SHIFT_HOURS: '0.01',
        MAX_MODEL_CALLS_PER_HOUR: '60'
      },
      stdio: 'ignore'
    });
    await waitForCheckpoint(checkpoint, 'rerun_003');
    run.kill('SIGKILL');
    await new Promise<void>((resolve) => run.once('exit', () => resolve()));
    const resumed = spawn(process.execPath, ['--import', tsxLoader, script], {
      cwd: root,
      env: {
        ...process.env,
        RERUNS: '6',
        SHIFT_HOURS: '0.01',
        MAX_MODEL_CALLS_PER_HOUR: '60'
      },
      stdio: 'ignore'
    });
    await new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => resumed.once('exit', (code, signal) => resolve({ code, signal })));
    const lines = readFileSync(executions, 'utf8').trim().split('\n').filter(Boolean).map((line) => JSON.parse(line) as { rerunIndex: number });
    const counts = new Map<number, number>();
    for (const entry of lines) counts.set(entry.rerunIndex, (counts.get(entry.rerunIndex) ?? 0) + 1);
    expect(counts.get(1)).toBe(1);
    expect(counts.get(2)).toBe(1);
    expect(counts.get(3)).toBe(1);
    rmSync(root, { recursive: true, force: true });
  }, 60_000);
});

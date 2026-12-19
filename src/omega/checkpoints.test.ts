import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { checkpointSaver, readSavedCheckpoint } from './checkpoints.js';

describe('checkpoint helpers', () => {
  it('write and read checkpoints atomically', () => {
    const dir = mkdtempSync(join(tmpdir(), 'night-shift-checkpoint-'));
    const save = checkpointSaver(dir);
    save({ kind: 'workflow.checkpointed', workflowRunId: 'run-1', checkpoint: { id: 'cp-1', phase: 'after_superstep', superstep: 3, completedNodeIds: ['input', 'scout'], nextNodeIds: ['rerun_001'], state: { input: { target: { name: 'fixture' } } } } as never });
    const record = readSavedCheckpoint(dir);
    expect(record.workflowRunId).toBe('run-1');
    expect(record.checkpoint.phase).toBe('after_superstep');
    expect(record.checkpoint.nextNodeIds).toEqual(['rerun_001']);
    expect(JSON.parse(readFileSync(join(dir, 'checkpoint.json'), 'utf8')).workflowRunId).toBe('run-1');
  });
});

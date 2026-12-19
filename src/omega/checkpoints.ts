import { readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { ensureDir } from '../lib/paths.js';
import type { AgentWorkflowCheckpoint } from '@future-agi/omega-core';

export interface SavedCheckpoint {
  workflowRunId: string;
  checkpoint: AgentWorkflowCheckpoint;
}

export function checkpointPath(dir: string): string {
  return join(dir, 'checkpoint.json');
}

export function checkpointSaver(dir: string) {
  ensureDir(dir);
  return (event: { kind: string; workflowRunId: string; checkpoint?: AgentWorkflowCheckpoint }) => {
    if (event.kind !== 'workflow.checkpointed' || event.checkpoint === undefined) return;
    const record: SavedCheckpoint = { workflowRunId: event.workflowRunId, checkpoint: event.checkpoint };
    const path = checkpointPath(dir);
    const tmp = `${path}.${randomUUID()}.tmp`;
    writeFileSync(tmp, `${JSON.stringify(record, null, 2)}\n`, 'utf8');
    renameSync(tmp, path);
  };
}

export function readSavedCheckpoint(dir: string): SavedCheckpoint {
  return JSON.parse(readFileSync(checkpointPath(dir), 'utf8')) as SavedCheckpoint;
}

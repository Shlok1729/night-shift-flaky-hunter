import { appendFileSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { ensureDir } from '../lib/paths.js';
import type { ModelFallbackInfo } from '@future-agi/omega-core';

export type ShiftLogScope = 'supervisor' | 'workflow' | 'fallback';

export interface ShiftLogEntry {
  timestamp: string;
  scope: ShiftLogScope;
  message: string;
  jobId?: string;
  target?: string;
  stepId?: string;
  kind?: string;
  details?: Record<string, unknown>;
}

export interface ShiftLogger {
  path: string;
  markdownPath: string;
  append(entry: ShiftLogEntry): void;
  logSupervisor(message: string, details?: Record<string, unknown>): void;
  logWorkflow(jobId: string, target: string, event: { kind: string; nodeId?: string; stepId?: string; checkpoint?: unknown; error?: string; nextNodeIds?: readonly string[]; currentNodeIds?: readonly string[]; attempt?: number; output?: unknown; }): void;
  logFallback(jobId: string, target: string, info: ModelFallbackInfo): void;
}

function markdownLine(entry: ShiftLogEntry): string {
  const scope = entry.scope === 'fallback' ? 'fallback' : entry.scope;
  const bits = [entry.timestamp, scope, entry.message];
  if (entry.jobId) bits.push(`job=${entry.jobId}`);
  if (entry.target) bits.push(`target=${entry.target}`);
  if (entry.stepId) bits.push(`step=${entry.stepId}`);
  if (entry.kind) bits.push(`kind=${entry.kind}`);
  if (entry.details && Object.keys(entry.details).length > 0) bits.push(JSON.stringify(entry.details));
  return `- ${bits.join(' | ')}`;
}

// The terminal shows the readable part of the log live: supervisor decisions, fallbacks, and each
// workflow step as it starts or fails. The files keep everything.
function consoleLine(entry: ShiftLogEntry): string | undefined {
  const time = entry.timestamp.slice(11, 19);
  if (entry.scope === 'workflow') {
    if (entry.kind === 'workflow.step.started' && entry.stepId) return `${time}  ${entry.jobId}  > ${entry.stepId}`;
    if (entry.kind === 'workflow.step.failed') return `${time}  ${entry.jobId}  x ${entry.stepId ?? ''} ${String(entry.details?.error ?? '')}`.trimEnd();
    return undefined;
  }
  const details = entry.details && Object.keys(entry.details).length > 0 ? `  ${JSON.stringify(entry.details)}` : '';
  return `${time}  [${entry.scope}] ${entry.message}${details}`.slice(0, 400);
}

export function createShiftLogger(shiftId: string): ShiftLogger {
  const dir = ensureDir(join('runs', shiftId));
  const path = join(dir, 'log.jsonl');
  const markdownPath = join(dir, 'log.md');
  const write = (entry: ShiftLogEntry) => {
    appendFileSync(path, `${JSON.stringify(entry)}\n`, 'utf8');
    appendFileSync(markdownPath, `${markdownLine(entry)}\n`, 'utf8');
    const line = consoleLine(entry);
    if (line !== undefined) process.stdout.write(`${line}\n`);
  };
  return {
    path,
    markdownPath,
    append: write,
    logSupervisor(message, details) {
      write({
        timestamp: new Date().toISOString(),
        scope: 'supervisor',
        message,
        ...(details ? { details } : {})
      });
    },
    logWorkflow(jobId, target, event) {
      write({
        timestamp: new Date().toISOString(),
        scope: 'workflow',
        message: event.kind,
        jobId,
        target,
        ...(event.nodeId ? { stepId: event.nodeId } : {}),
        kind: event.kind,
        ...(event.attempt !== undefined || event.error !== undefined || event.nextNodeIds !== undefined || event.currentNodeIds !== undefined || event.output !== undefined
          ? {
              details: {
                ...(event.attempt !== undefined ? { attempt: event.attempt } : {}),
                ...(event.error !== undefined ? { error: event.error } : {}),
                ...(event.nextNodeIds !== undefined ? { nextNodeIds: [...event.nextNodeIds] } : {}),
                ...(event.currentNodeIds !== undefined ? { currentNodeIds: [...event.currentNodeIds] } : {}),
                ...(event.output !== undefined ? { output: event.output } : {})
              }
            }
          : {})
      });
    },
    logFallback(jobId, target, info) {
      write({
        timestamp: new Date().toISOString(),
        scope: 'fallback',
        message: `fallback ${info.from} -> ${info.to}`,
        jobId,
        target,
        details: { from: info.from, to: info.to, attempt: info.attempt, error: String(info.error) }
      });
    }
  };
}

export function readShiftLog(path: string): ShiftLogEntry[] {
  try {
    return readFileSync(path, 'utf8').trim().split('\n').filter(Boolean).map((line) => JSON.parse(line) as ShiftLogEntry);
  } catch {
    return [];
  }
}

import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { type AgentWorkflowStreamEvent, type JsonValue } from '@future-agi/omega-core';
import { STATE_DIR, WORKSPACES_DIR, ensureDir } from '../lib/paths.js';
import { checkpointPath, checkpointSaver, readSavedCheckpoint } from '../omega/checkpoints.js';
import { createHuntRunner, createHuntWorkflow, type HuntTarget, type HuntTallyResult } from '../omega/hunt-workflow.js';
import { createFixRunner, createFixWorkflow, extractResultMessage, fixWorkflowInternals, writeHuntEvidence, type HuntEvidence, type FixJobInput, type FixJobOutcome } from '../omega/fix-workflow.js';
import { createShiftLogger, type ShiftLogger } from './log.js';

export type ShiftJobStatus = 'pending' | 'running' | 'completed' | 'failed';
export type ShiftJobKind = 'hunt' | 'fix';

export interface HuntShiftJob {
  id: string;
  kind: 'hunt';
  target: HuntTarget;
  status: ShiftJobStatus;
  depth: number;
  reruns: number;
  currentStep?: string;
  flakyTests: string[];
  /** Per flaky test: how often it failed in this hunt round, with its failure messages. */
  flakyEvidence?: Record<string, HuntEvidence>;
  alwaysFailing: string[];
  error?: string;
}

export interface FixShiftJob {
  id: string;
  kind: 'fix';
  target: HuntTarget;
  test: string;
  status: 'pending' | 'running' | 'completed' | 'failed';
  baselineFailing: string[];
  huntEvidence?: HuntEvidence;
  currentStep?: string;
  outcome?: FixJobOutcome;
  error?: string;
}

export type ShiftJob = HuntShiftJob | FixShiftJob;

export interface ShiftState {
  shiftId: string;
  startedAt: string;
  deadlineAt: string;
  baseReruns: number;
  huntDepth: number;
  currentJobId?: string;
  fixBudgetReached?: boolean;
  queue: ShiftJob[];
}

export interface RunShiftOptions {
  targets?: HuntTarget[];
  baseReruns?: number;
  shiftId?: string;
  deadlineAt?: string;
}

const statePath = join(STATE_DIR, 'shift.json');
const jobsDir = join(STATE_DIR, 'jobs');
const defaults = { baseReruns: Number(process.env.RERUNS ?? '6'), maxReruns: Number(process.env.MAX_RERUNS ?? '100'), maxFixes: Number(process.env.MAX_FIXES ?? '10'), shiftHours: Number(process.env.SHIFT_HOURS ?? '8') };

function jobDir(jobId: string): string {
  return join(jobsDir, jobId);
}

function atomicWriteJson(path: string, value: unknown): void {
  ensureDir(dirname(path));
  const tmp = `${path}.${randomUUID()}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
  renameSync(tmp, path);
}

function readJson<T>(path: string): T {
  return JSON.parse(readFileSync(path, 'utf8')) as T;
}

function defaultTargets(): HuntTarget[] {
  try {
    const raw = readFileSync('targets.json', 'utf8');
    const value = JSON.parse(raw) as unknown;
    if (!Array.isArray(value) || value.length === 0) return [{ name: 'fixture', repo: 'local' }];
    return value.flatMap((entry) => {
      if (!entry || typeof entry !== 'object') return [];
      const record = entry as Record<string, unknown>;
      const name = typeof record.name === 'string' ? record.name : undefined;
      const repo = typeof record.repo === 'string' ? record.repo : undefined;
      if (!name || !repo) return [];
      const target: HuntTarget = { name, repo };
      if (typeof record.branch === 'string') target.branch = record.branch;
      if (typeof record.prBase === 'string') target.prBase = record.prBase;
      if (Array.isArray(record.setup)) target.setup = record.setup.filter((entry): entry is string[] => Array.isArray(entry) && entry.every((item) => typeof item === 'string'));
    if (Array.isArray(record.testArgs)) target.testArgs = record.testArgs.filter((item): item is string => typeof item === 'string');
    if (Array.isArray(record.testGlobs)) target.testGlobs = record.testGlobs.filter((item): item is string => typeof item === 'string');
    if (typeof record.sonarKey === 'string') target.sonarKey = record.sonarKey;
      if (typeof record.nodeOptions === 'string') target.nodeOptions = record.nodeOptions;
      return [target];
    });
  } catch {
    return [{ name: 'fixture', repo: 'local' }];
  }
}

function huntJobId(target: HuntTarget, depth: number): string {
  return `hunt-${target.name}-d${depth}`;
}

function fixJobId(target: HuntTarget, test: string): string {
  const slug = test
    .split(/[^a-zA-Z0-9]+/)
    .filter(Boolean)
    .join('-')
    .slice(0, 32);
  return `fix-${target.name}-${slug || 'test'}`;
}

function createInitialState(targets: HuntTarget[], baseReruns: number, deadlineAt: string): ShiftState {
  return {
    shiftId: `shift-${randomUUID()}`,
    startedAt: new Date().toISOString(),
    deadlineAt,
    baseReruns,
    huntDepth: 1,
    queue: targets.map((target) => ({ id: huntJobId(target, 1), kind: 'hunt', target, status: 'pending', depth: 1, reruns: baseReruns, flakyTests: [], alwaysFailing: [] }))
  };
}

function loadState(options: RunShiftOptions): ShiftState {
  if (existsSync(statePath)) return readJson<ShiftState>(statePath);
  const baseReruns = options.baseReruns ?? defaults.baseReruns;
  const shiftHours = Number.isFinite(defaults.shiftHours) && defaults.shiftHours > 0 ? defaults.shiftHours : 8;
  const deadlineAt = options.deadlineAt ?? new Date(Date.now() + shiftHours * 60 * 60 * 1000).toISOString();
  const state = createInitialState(options.targets ?? defaultTargets(), baseReruns, deadlineAt);
  ensureDir(STATE_DIR);
  ensureDir(jobsDir);
  atomicWriteJson(statePath, state);
  return state;
}

function saveState(state: ShiftState): void {
  ensureDir(STATE_DIR);
  atomicWriteJson(statePath, state);
}

function findJob(state: ShiftState, jobId?: string): ShiftJob | undefined {
  return jobId === undefined ? undefined : state.queue.find((job) => job.id === jobId);
}

function createJobLogger(state: ShiftState, job: { id: string; target: HuntTarget; currentStep?: string }, logger: ShiftLogger): (event: AgentWorkflowStreamEvent) => Promise<void> {
  const save = checkpointSaver(jobDir(job.id));
  return async (event: AgentWorkflowStreamEvent) => {
    logger.logWorkflow(job.id, job.target.name, event);
    if (event.kind === 'workflow.step.started' || event.kind === 'workflow.step.finished') {
      if (event.nodeId !== undefined) job.currentStep = event.nodeId;
      saveState(state);
    }
    if (event.kind !== 'workflow.checkpointed' || event.checkpoint === undefined) return;
    save(event);
    job.currentStep = event.checkpoint.nextNodeIds?.[0] ?? 'finished';
    saveState(state);
  };
}

function fixStepRank(step?: string): number {
  if (step === undefined) return -1;
  if (step === 'prepare') return 0;
  if (step.startsWith('reproduce_')) return 1;
  if (step === 'repro_tally') return 2;
  if (step === 'gate_repro') return 3;
  if (step === 'analyst_input') return 4;
  if (step === 'analyst') return 5;
  if (step === 'analyst_parse') return 6;
  if (step === 'fixer') return 7;
  if (step === 'guard') return 8;
  if (step.startsWith('verify_')) return 9;
  if (step === 'verify_tally') return 10;
  if (step === 'fix_summary') return 11;
  if (step === 'output' || step === 'finished') return 12;
  return -1;
}

function countFixesReachedFixer(state: ShiftState): number {
  return state.queue.filter((job): job is FixShiftJob => job.kind === 'fix' && fixStepRank(job.currentStep) >= 7).length;
}

function updateFixBudget(state: ShiftState, logger: ShiftLogger): void {
  const cap = Number.isFinite(defaults.maxFixes) && defaults.maxFixes > 0 ? defaults.maxFixes : 10;
  if (state.fixBudgetReached) return;
  if (countFixesReachedFixer(state) < cap) return;
  state.fixBudgetReached = true;
  logger.logSupervisor('fix budget reached', { maxFixes: cap, countedFixes: countFixesReachedFixer(state) });
  saveState(state);
}

function ensureHuntRound(state: ShiftState, logger: ShiftLogger): void {
  const currentDepth = state.huntDepth;
  const currentJobs = state.queue.filter((job): job is HuntShiftJob => job.kind === 'hunt' && job.depth === currentDepth);
  if (currentJobs.length === 0 || currentJobs.some((job) => job.status !== 'completed' && job.status !== 'failed')) return;
  if (Date.now() >= Date.parse(state.deadlineAt)) return;
  const nextDepth = currentDepth + 1;
  const cap = Number.isFinite(defaults.maxReruns) && defaults.maxReruns > 0 ? defaults.maxReruns : 100;
  const reruns = Math.min(cap, state.baseReruns * 2 ** (nextDepth - 1));
  for (const job of currentJobs) {
    const target = job.target;
    const nextId = huntJobId(target, nextDepth);
    if (state.queue.some((entry) => entry.id === nextId)) continue;
    state.queue.push({ id: nextId, kind: 'hunt', target, status: 'pending', depth: nextDepth, reruns, flakyTests: [], alwaysFailing: [] });
  }
  state.huntDepth = nextDepth;
  logger.logSupervisor(`queued deeper hunt round ${nextDepth}`, { reruns });
  saveState(state);
}

function queueFixJobs(state: ShiftState, job: HuntShiftJob, logger: ShiftLogger): void {
  for (const test of job.flakyTests) {
    const id = fixJobId(job.target, test);
    if (state.queue.some((entry) => entry.id === id)) continue;
    const huntEvidence = job.flakyEvidence?.[test];
    state.queue.push({ id, kind: 'fix', target: job.target, test, status: 'pending', baselineFailing: job.alwaysFailing, ...(huntEvidence ? { huntEvidence } : {}) });
  }
  if (job.flakyTests.length > 0) {
    logger.logSupervisor(`queued ${job.flakyTests.length} fix job(s) for ${job.target.name}`, { flakyTests: job.flakyTests, alwaysFailing: job.alwaysFailing });
    saveState(state);
  }
}

async function runHuntJob(state: ShiftState, job: HuntShiftJob, logger: ShiftLogger): Promise<HuntTallyResult> {
  const workflow = createHuntWorkflow(job.target, job.reruns);
  const jobStateDir = ensureDir(jobDir(job.id));
  const executionLogPath = join(jobStateDir, 'executions.jsonl');
  const input = {
    target: {
      name: job.target.name,
      repo: job.target.repo,
      ...(job.target.branch !== undefined ? { branch: job.target.branch } : {}),
      ...(job.target.prBase !== undefined ? { prBase: job.target.prBase } : {}),
      ...(job.target.setup !== undefined ? { setup: job.target.setup } : {}),
      ...(job.target.testArgs !== undefined ? { testArgs: job.target.testArgs } : {}),
      ...(job.target.testGlobs !== undefined ? { testGlobs: job.target.testGlobs } : {}),
      ...(job.target.sonarKey !== undefined ? { sonarKey: job.target.sonarKey } : {}),
      ...(job.target.nodeOptions !== undefined ? { nodeOptions: job.target.nodeOptions } : {})
    },
    workspaceRoot: WORKSPACES_DIR,
    executionLogPath,
    jobStateDir
  } as const;
  const onEvent = createJobLogger(state, job, logger);
  const checkpoint = existsSync(checkpointPath(jobStateDir)) ? readSavedCheckpoint(jobStateDir) : null;
  const runner = createHuntRunner({ onEvent });
  job.status = 'running';
  state.currentJobId = job.id;
  saveState(state);
  logger.logSupervisor(checkpoint ? `resumed job ${job.id} at step ${job.currentStep ?? checkpoint.checkpoint.nextNodeIds?.[0] ?? 'finished'}` : `started job ${job.id}`, { jobId: job.id, depth: job.depth, reruns: job.reruns });
  const result = checkpoint
    ? await runner.resume(workflow, { input: checkpoint.checkpoint.state.input as unknown as typeof input }, { checkpoint: checkpoint.checkpoint })
    : await runner.run(workflow, { input: input as unknown as typeof input });
  if (result.status !== 'succeeded') {
    job.status = 'failed';
    job.error = `hunt job ${job.id} failed: ${JSON.stringify(result.output)}`;
    delete state.currentJobId;
    saveState(state);
    throw new Error(job.error);
  }
  const output = result.output as unknown as HuntTallyResult;
  job.status = 'completed';
  job.currentStep = 'finished';
  job.flakyTests = output.flakyTests.map((entry) => entry.id);
  job.flakyEvidence = Object.fromEntries(output.flakyTests.map((entry) => [entry.id, { failed: entry.failed, runs: entry.runs, messages: entry.messages }]));
  job.alwaysFailing = output.alwaysFailing;
  delete state.currentJobId;
  queueFixJobs(state, job, logger);
  saveState(state);
  updateFixBudget(state, logger);
  return output;
}

function pickNextHuntJob(state: ShiftState): HuntShiftJob | undefined {
  return state.queue.find((job): job is HuntShiftJob => job.kind === 'hunt' && job.status === 'pending');
}

function pickNextFixJob(state: ShiftState): FixShiftJob | undefined {
  if (state.fixBudgetReached) return undefined;
  return state.queue.find((job): job is FixShiftJob => job.kind === 'fix' && job.status === 'pending');
}

async function runFixJob(state: ShiftState, job: FixShiftJob, logger: ShiftLogger): Promise<FixJobOutcome> {
  const input: FixJobInput = { jobId: job.id, target: job.target, testId: job.test, baselineFailing: job.baselineFailing, jobStateDir: jobDir(job.id), workspaceRoot: WORKSPACES_DIR };
  const workflow = createFixWorkflow();
  const jobStateDir = jobDir(job.id);
  const checkpoint = existsSync(checkpointPath(jobStateDir)) ? readSavedCheckpoint(jobStateDir) : null;
  // The hunt's own runs are the reproduction evidence: same machine, same night.
  if (!checkpoint && job.huntEvidence) writeHuntEvidence(jobStateDir, job.huntEvidence);
  const onEvent = createJobLogger(state, job, logger);
  const runner = createFixRunner({ onEvent });
  job.status = 'running';
  state.currentJobId = job.id;
  saveState(state);
  logger.logSupervisor(checkpoint ? `resumed job ${job.id} at step ${job.currentStep ?? checkpoint.checkpoint.nextNodeIds?.[0] ?? 'finished'}` : `started job ${job.id}`, { jobId: job.id, test: job.test });
  const result = checkpoint
    ? await runner.resume(workflow, { input: checkpoint.checkpoint.state.input as unknown as JsonValue }, { checkpoint: checkpoint.checkpoint })
    : await runner.run(workflow, { input: input as unknown as JsonValue });
  const outcome = result.status === 'succeeded'
    ? result.output as unknown as FixJobOutcome
    : fixWorkflowInternals.fixOutcomeFromError(extractResultMessage(result.output));
  job.outcome = outcome;
  job.status = outcome.outcome === 'error' ? 'failed' : 'completed';
  if (outcome.outcome === 'error' && outcome.reason !== undefined) job.error = outcome.reason;
  else delete job.error;
  delete state.currentJobId;
  saveState(state);
  logger.logSupervisor('finished fix job', { jobId: job.id, outcome: outcome.outcome, reason: outcome.reason, prUrl: outcome.prUrl });
  updateFixBudget(state, logger);
  return outcome;
}

function attachSignalHandlers(logger: ShiftLogger): () => void {
  const handler = (signal: NodeJS.Signals) => {
    logger.logSupervisor('shift paused by operator', { signal });
    process.exit(0);
  };
  process.once('SIGINT', handler);
  process.once('SIGTERM', handler);
  return () => {
    process.removeListener('SIGINT', handler);
    process.removeListener('SIGTERM', handler);
  };
}

export function readShiftState(): ShiftState | null {
  return existsSync(statePath) ? readJson<ShiftState>(statePath) : null;
}

export function describeShiftState(state: ShiftState | null): string {
  if (state === null) return 'no shift state found';
  const lines = [
    `shift ${state.shiftId}`,
    `started: ${state.startedAt}`,
    `deadline: ${state.deadlineAt}`,
    `queue:`
  ];
  for (const job of state.queue) {
    const current = job.currentStep ? ` step=${job.currentStep}` : '';
    const extra = job.kind === 'hunt'
      ? ` depth=${job.depth} reruns=${job.reruns}`
      : ` test=${job.test}${job.outcome ? ` outcome=${job.outcome.outcome}${job.outcome.prUrl ? ` prUrl=${job.outcome.prUrl}` : ''}` : ''}`;
    lines.push(`  - ${job.status} ${job.kind} ${job.id}${extra}${current}`);
  }
  const running = findJob(state, state.currentJobId);
  lines.push(running?.currentStep ? `current step: ${running.currentStep}` : 'current step: idle');
  return lines.join('\n');
}

export async function runShiftSupervisor(options: RunShiftOptions = {}): Promise<ShiftState> {
  const state = loadState(options);
  const logger = createShiftLogger(state.shiftId);
  const detachSignals = attachSignalHandlers(logger);
  try {
    while (Date.now() < Date.parse(state.deadlineAt)) {
      if (state.currentJobId !== undefined) {
        const running = findJob(state, state.currentJobId);
        if (running && running.status === 'running') {
          try {
            if (running.kind === 'hunt') {
              await runHuntJob(state, running, logger);
              ensureHuntRound(state, logger);
            } else {
              await runFixJob(state, running, logger);
            }
            continue;
          } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            running.status = 'failed';
            running.error = message;
            delete state.currentJobId;
            saveState(state);
            logger.logSupervisor('job failed', { jobId: running.id, kind: running.kind, error: message });
            continue;
          }
        }
      }
      updateFixBudget(state, logger);
      const nextFix = pickNextFixJob(state);
      if (nextFix !== undefined) {
        try {
          await runFixJob(state, nextFix, logger);
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          nextFix.status = 'failed';
          nextFix.error = message;
          delete state.currentJobId;
          saveState(state);
          logger.logSupervisor('job failed', { jobId: nextFix.id, kind: nextFix.kind, error: message });
        }
        continue;
      }
      const next = pickNextHuntJob(state);
      if (next === undefined) {
        ensureHuntRound(state, logger);
        if (pickNextHuntJob(state) === undefined && pickNextFixJob(state) === undefined) break;
        continue;
      }
      try {
        await runHuntJob(state, next, logger);
        ensureHuntRound(state, logger);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        next.status = 'failed';
        next.error = message;
        delete state.currentJobId;
        saveState(state);
        logger.logSupervisor('job failed', { jobId: next.id, kind: next.kind, error: message });
      }
    }
    saveState(state);
    return state;
  } finally {
    detachSignals();
  }
}

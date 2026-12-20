import { existsSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { AgentWorkflowRunner, OmegaRuntime, ToolRegistry, agent, agentStep, defineWorkflow, inputStep, outputStep, tool, type JsonValue } from '@future-agi/omega-core';
import { CommandSubagentRunner, createShellSubagentProfile, LocalSandbox, subagentRunResultToJson } from '@future-agi/omega-core';
import { ensureDir } from '../lib/paths.js';
import type { FlakeCause } from '../types.js';
import type { HuntTarget, SuiteRunResult } from './hunt-workflow.js';

export interface FixJobInput {
  jobId: string;
  target: HuntTarget;
  testId: string;
  baselineFailing: string[];
  jobStateDir: string;
  workspaceRoot: string;
}

export interface FixJobOutcome {
  outcome: 'not-reproduced' | 'rejected-by-guard' | 'not-verified' | 'merge-ready' | 'blocked-by-sonar' | 'gate-unknown';
  reason?: string;
  cause?: FlakeCause;
  evidence?: string;
  plan?: string;
  reproRate?: number;
  pAtOldRate?: number;
}

const fixerPromptName = 'fixer-prompt.md';
const fixerJsonlName = 'fixer.jsonl';

function fixedBinary(name: 'git' | 'gh' | 'npm'): string {
  const candidates: Record<'git' | 'gh' | 'npm', string[]> = {
    git: ['/usr/bin/git', '/opt/homebrew/bin/git', '/usr/local/bin/git'],
    gh: ['/opt/homebrew/bin/gh', '/usr/local/bin/gh', '/usr/bin/gh'],
    npm: [join(dirname(process.execPath), 'npm')]
  };
  const found = candidates[name].find((binary) => existsSync(binary));
  if (!found) throw new Error(`Unable to find fixed ${name} binary`);
  return found;
}

function createFixedEnv(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const { PATH: _ignored, ...baseEnv } = process.env;
  return { ...baseEnv, ...extra, PATH: ['/usr/bin', '/bin', '/usr/sbin', '/sbin', '/opt/homebrew/bin', '/usr/local/bin'].join(':') };
}

function workspaceDir(job: FixJobInput): string {
  return join(job.workspaceRoot, `fix-${job.jobId}`);
}

function setupCommands(target: HuntTarget): string[][] {
  return target.setup ?? [];
}

function cloneTarget(job: FixJobInput): string {
  const dir = workspaceDir(job);
  rmSync(dir, { recursive: true, force: true });
  ensureDir(dir);
  execFileSync(fixedBinary('git'), ['clone', '--depth', '1', '--branch', job.target.branch ?? 'main', job.target.repo, dir], { stdio: 'pipe', env: createFixedEnv() });
  execFileSync(fixedBinary('git'), ['checkout', '-B', `nightshift/${job.jobId}`], { cwd: dir, stdio: 'pipe', env: createFixedEnv() });
  return dir;
}

function runSetup(target: HuntTarget, dir: string): void {
  for (const command of setupCommands(target)) {
    if (command[0] !== 'npm') throw new Error('Only npm setup commands are supported');
    execFileSync(join(dirname(process.execPath), 'npm'), command.slice(1), { cwd: dir, stdio: 'pipe', env: createFixedEnv() });
  }
}

function writeFixerPrompt(job: FixJobInput, analyst: unknown, messages: string[], dir: string): string {
  const path = join(job.jobStateDir, fixerPromptName);
  writeFileSync(path, [JSON.stringify({ analyst, messages, rules: ['edit ONLY the test file', 'never skip, delete, .only, todo, or comment out assertions', 'never just raise a timeout/threshold without explaining why in a code comment', 'keep the test\'s intent'] }, null, 2), ''].join('\n'), 'utf8');
  return path;
}

function collectFailureMessages(runsDir: string): string[] {
  const messages = new Set<string>();
  for (const entry of readdirSync(runsDir)) {
    if (!entry.endsWith('.json')) continue;
    const run = JSON.parse(readFileSync(join(runsDir, entry), 'utf8')) as SuiteRunResult;
    for (const failure of run.failedTests) messages.add(failure.message);
  }
  return [...messages].slice(0, 3);
}

export function guardFixDiff(args: { workspaceDir: string; testFile: string }): { ok: boolean; reason?: string } {
  const diff = execFileSync(fixedBinary('git'), ['diff', '--name-only'], { cwd: args.workspaceDir, encoding: 'utf8', env: createFixedEnv() }).trim().split('\n').filter(Boolean);
  if (diff.length !== 1 || diff[0] !== args.testFile) return { ok: false, reason: 'diff must touch only the target test file' };
  const patch = execFileSync(fixedBinary('git'), ['diff', '--', args.testFile], { cwd: args.workspaceDir, encoding: 'utf8', env: createFixedEnv() });
  if (/\.skip|skip:|\.only|todo/i.test(patch)) return { ok: false, reason: 'diff adds a skip/only/todo' };
  if (/^[-].*(assert|t\.assert|expect)\b/m.test(patch)) return { ok: false, reason: 'diff removes an assertion' };
  return { ok: true };
}

export function verifyTally(args: { targetTest: string; baselineFailing: string[]; reproduce: SuiteRunResult[]; verify: SuiteRunResult[] }): { ok: boolean; reason?: string; pAtOldRate: number } {
  const reproFails = args.reproduce.filter((run) => run.failedTests.some((entry) => entry.id === args.targetTest)).length;
  const reproRate = args.reproduce.length === 0 ? 0 : reproFails / args.reproduce.length;
  const verifyFails = args.verify.filter((run) => run.failedTests.some((entry) => entry.id === args.targetTest)).length;
  if (verifyFails > 0) return { ok: false, reason: 'target test still fails', pAtOldRate: (1 - reproRate) ** args.verify.length };
  for (const test of args.baselineFailing) {
    const reproCount = args.reproduce.filter((run) => run.failedTests.some((entry) => entry.id === test)).length;
    const verifyCount = args.verify.filter((run) => run.failedTests.some((entry) => entry.id === test)).length;
    if (verifyCount > reproCount) return { ok: false, reason: `baseline failing test got worse: ${test}`, pAtOldRate: (1 - reproRate) ** args.verify.length };
  }
  return { ok: true, pAtOldRate: (1 - reproRate) ** args.verify.length };
}

async function runFixer(job: FixJobInput, analystJson: { cause: FlakeCause; evidence: string; plan: string }, failureMessages: string[]): Promise<string> {
  const dir = workspaceDir(job);
  const promptPath = writeFixerPrompt(job, analystJson, failureMessages, dir);
  const profile = createShellSubagentProfile({ id: 'fixer', name: 'fixer', command: process.execPath, args: ['--version'], env: {}, timeoutMs: 15 * 60 * 1000 });
  const runner = new CommandSubagentRunner({ defaultTimeoutMs: 15 * 60 * 1000 });
  const result = await runner.run({ task: readFileSync(promptPath, 'utf8'), profile, sandbox: new LocalSandbox(dir) });
  writeFileSync(join(job.jobStateDir, fixerJsonlName), `${JSON.stringify(subagentRunResultToJson(result))}\n`, 'utf8');
  return promptPath;
}

const analystAgent = agent({ name: 'fix analyst', instructions: 'Return strict JSON with cause, evidence, and plan.', model: 'openai:gpt-5.4-mini' });

export function createFixWorkflow() {
  return defineWorkflow({
    id: 'fix-workflow',
    name: 'Fix workflow',
    steps: [inputStep(), agentStep('analyst', analystAgent), outputStep('output', { inputFrom: 'nodes.analyst.content' })]
  }).workflow;
}

export function createFixRunner() {
  const tools = new ToolRegistry();
  const runtime = new OmegaRuntime({ tools });
  return new AgentWorkflowRunner({ runtime });
}

export function fixWorkflowTools() {
  return {
    prepare: tool({ name: 'fix_prepare', description: 'Clone and set up a fix workspace.', inputSchema: { type: 'object', properties: { jobId: { type: 'string' }, target: { type: 'object' }, baselineFailing: { type: 'array', items: { type: 'string' } }, jobStateDir: { type: 'string' }, workspaceRoot: { type: 'string' } }, required: ['jobId', 'target', 'baselineFailing', 'jobStateDir', 'workspaceRoot'], additionalProperties: false }, execute: (input) => ({ workspaceDir: cloneTarget(input as unknown as FixJobInput) } as unknown as JsonValue) }),
    guard: tool({ name: 'fix_guard', description: 'Guard the fix diff.', inputSchema: { type: 'object', properties: { workspaceDir: { type: 'string' }, testFile: { type: 'string' } }, required: ['workspaceDir', 'testFile'], additionalProperties: false }, execute: (input) => guardFixDiff(input as unknown as { workspaceDir: string; testFile: string }) as unknown as JsonValue })
  };
}

export const fixWorkflowInternals = { collectFailureMessages, runFixer, verifyTally, writeFixerPrompt, setupCommands };

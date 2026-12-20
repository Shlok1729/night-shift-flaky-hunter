import { existsSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import {
  AgentWorkflowRunner,
  OmegaRuntime,
  ProviderRegistry,
  ToolRegistry,
  agent,
  agentStep,
  defineWorkflow,
  inputStep,
  outputStep,
  tool,
  toolStep,
  type JsonValue,
  type ModelProvider
} from '@future-agi/omega-core';
import { CommandSubagentRunner, createShellSubagentProfile, LocalSandbox, subagentRunResultToJson } from '@future-agi/omega-core';
import { ensureDir } from '../lib/paths.js';
import { createModel } from './models.js';
import { createFixedEnv, prepareWorkspace, runSuiteOnce, type HuntTarget, type SuiteRunResult } from './hunt-workflow.js';
import type { FlakeCause } from '../types.js';

export interface FixJobInput {
  jobId: string;
  target: HuntTarget;
  testId: string;
  baselineFailing: string[];
  jobStateDir: string;
  workspaceRoot: string;
}

export interface FixJobOutcome {
  outcome: 'not-reproduced' | 'rejected-by-guard' | 'not-verified' | 'merge-ready' | 'blocked-by-sonar' | 'gate-unknown' | 'verified';
  reason?: string;
  cause?: FlakeCause;
  evidence?: string;
  plan?: string;
  reproRate?: number;
  pAtOldRate?: number;
}

interface AnalystResult {
  cause: FlakeCause;
  evidence: string;
  plan: string;
}

interface ReproSummary {
  reproRate: number;
  failures: number;
  runs: number;
  messages: string[];
}

interface VerifySummary {
  reproRate: number;
  pAtOldRate: number;
  verifyRuns: SuiteRunResult[];
}

interface FixerContext {
  job: FixJobInput;
  workspaceDir: string;
  testFile: string;
  promptPath: string;
  prompt: string;
  repro: ReproSummary;
  analyst: AnalystResult;
}

interface FixRunnerOptions {
  model?: ModelProvider;
  fixer?: (ctx: FixerContext) => Promise<void>;
}

const analystModelId = 'fix-analyst';
const fixerPromptName = 'fixer-prompt.md';
const fixerJsonlName = 'fixer.jsonl';
const fixerRules = [
  'edit ONLY the test file',
  'never skip, delete, .only, todo, or comment out assertions',
  'never just raise a timeout/threshold without explaining why in a code comment',
  'keep the test\'s intent',
  'do not commit, stash or reset: leave your change in the working tree'
] as const;
const fixedGit = ['/usr/bin/git', '/opt/homebrew/bin/git', '/usr/local/bin/git'].find((binary) => existsSync(binary));
const targetSchema = {
  type: 'object',
  properties: {
    name: { type: 'string' },
    repo: { type: 'string' },
    branch: { type: 'string' },
    prBase: { type: 'string' },
    setup: { type: 'array', items: { type: 'array', items: { type: 'string' } } },
    testArgs: { type: 'array', items: { type: 'string' } },
    testGlobs: { type: 'array', items: { type: 'string' } },
    sonarKey: { type: 'string' },
    nodeOptions: { type: 'string' }
  },
  required: ['name', 'repo'],
  additionalProperties: false
};

function fixedBinary(name: 'git'): string {
  if (fixedGit !== undefined) return fixedGit;
  throw new Error(`Unable to find fixed ${name} binary`);
}

function workspaceDir(job: FixJobInput): string {
  return join(job.workspaceRoot, `fix-${job.jobId}`);
}

function git(args: string[], cwd: string): string {
  return execFileSync(fixedBinary('git'), args, { cwd, encoding: 'utf8', env: createFixedEnv() }).trim();
}

function gitRaw(args: string[], cwd: string): Buffer {
  return execFileSync(fixedBinary('git'), args, { cwd, env: createFixedEnv() });
}

function ensureBaselineGitRepo(dir: string): void {
  if (existsSync(join(dir, '.git'))) return;
  gitRaw(['init', '-q'], dir);
  gitRaw(['add', '-A'], dir);
  gitRaw(['-c', 'user.name=night-shift', '-c', 'user.email=night-shift@localhost', 'commit', '-qm', 'baseline'], dir);
}

function getTestFile(testId: string): string {
  return testId.split('::')[0] ?? testId;
}

function getTestName(testId: string): string {
  return testId.split('::')[1] ?? testId;
}

function uniqueMessages(runs: SuiteRunResult[], testId: string): string[] {
  const seen = new Set<string>();
  const messages: string[] = [];
  for (const run of runs) {
    for (const failure of run.failedTests) {
      if (failure.id !== testId || seen.has(failure.message)) continue;
      seen.add(failure.message);
      messages.push(failure.message);
      if (messages.length === 3) return messages;
    }
  }
  return messages;
}

function readRunFiles(runsDir: string): SuiteRunResult[] {
  if (!existsSync(runsDir)) return [];
  return readdirSync(runsDir)
    .filter((entry) => entry.endsWith('.json'))
    .sort()
    .map((entry) => JSON.parse(readFileSync(join(runsDir, entry), 'utf8')) as SuiteRunResult);
}

function summarizeReproRuns(runs: SuiteRunResult[], testId: string): ReproSummary {
  const totalRuns = runs.length;
  const failures = runs.filter((run) => run.failedTests.some((entry) => entry.id === testId)).length;
  return {
    reproRate: totalRuns === 0 ? 0 : failures / totalRuns,
    failures,
    runs: totalRuns,
    messages: uniqueMessages(runs, testId)
  };
}

function readTestExcerpt(workspaceDir: string, testFile: string, testName: string): string {
  const path = join(workspaceDir, testFile);
  const lines = readFileSync(path, 'utf8').split(/\r?\n/);
  const matchIndex = Math.max(0, lines.findIndex((line) => line.includes(testName)));
  const start = Math.max(0, matchIndex - 200);
  const end = Math.min(lines.length, start + 400);
  return lines.slice(start, end).map((line, index) => `${String(start + index + 1).padStart(4, ' ')} | ${line}`).join('\n');
}

function buildAnalystPrompt(args: { testId: string; workspaceDir: string; testFile: string; repro: ReproSummary }): string {
  const testName = getTestName(args.testId);
  const messages = args.repro.messages.length > 0 ? args.repro.messages.map((message) => `- ${message}`).join('\n') : '- none';
  const excerpt = readTestExcerpt(args.workspaceDir, args.testFile, testName);
  return [
    '# Fix analyst prompt',
    '',
    `Test id: ${args.testId}`,
    `Test file: ${args.testFile}`,
    `Repro rate: ${args.repro.reproRate}`,
    '',
    'Failure messages:',
    messages,
    '',
    'Test excerpt:',
    '```text',
    excerpt,
    '```',
    '',
    'Return strict JSON only:',
    '{ "cause": one of FlakeCause, "evidence": string, "plan": string }',
    `Allowed causes: timing, test-order, shared-state, network, randomness, date-time, unknown`
  ].join('\n');
}

function parseFirstJsonBlock(raw: string): string | undefined {
  const start = raw.indexOf('{');
  if (start < 0) return undefined;
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let index = start; index < raw.length; index += 1) {
    const char = raw[index];
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (char === '\\') {
        escaped = true;
      } else if (char === '"') {
        inString = false;
      }
      continue;
    }
    if (char === '"') {
      inString = true;
      continue;
    }
    if (char === '{') depth += 1;
    if (char === '}') {
      depth -= 1;
      if (depth === 0) return raw.slice(start, index + 1);
    }
  }
  return undefined;
}

function isFlakeCause(value: unknown): value is FlakeCause {
  return value === 'timing' || value === 'test-order' || value === 'shared-state' || value === 'network' || value === 'randomness' || value === 'date-time' || value === 'unknown';
}

function parseAnalystResponse(raw: string): AnalystResult {
  const block = parseFirstJsonBlock(raw);
  if (block === undefined) return { cause: 'unknown', evidence: '', plan: raw.slice(0, 1000) };
  try {
    const parsed = JSON.parse(block) as { cause?: unknown; evidence?: unknown; plan?: unknown };
    if (!isFlakeCause(parsed.cause)) return { cause: 'unknown', evidence: '', plan: raw.slice(0, 1000) };
    return {
      cause: parsed.cause,
      evidence: typeof parsed.evidence === 'string' ? parsed.evidence : '',
      plan: typeof parsed.plan === 'string' ? parsed.plan : raw.slice(0, 1000)
    };
  } catch {
    return { cause: 'unknown', evidence: '', plan: raw.slice(0, 1000) };
  }
}

function readStatusLines(workspaceDir: string): string[] {
  const status = git(['status', '--porcelain', '--untracked-files=all'], workspaceDir);
  return status.length === 0 ? [] : status.split(/\r?\n/).filter(Boolean);
}

function changedFiles(workspaceDir: string): string[] {
  const diff = git(['diff', '--name-only'], workspaceDir);
  return diff.length === 0 ? [] : diff.split(/\r?\n/).filter(Boolean);
}

function writeJsonlRecord(path: string, record: JsonValue): void {
  writeFileSync(path, `${JSON.stringify(record)}\n`, 'utf8');
}

async function defaultFixerRun(args: FixerContext): Promise<{ exitCode: number; changedFiles: string[] }> {
  const tirion = process.env.TIRION_BIN ?? '/Users/shlok/.local/bin/tirion';
  const profile = createShellSubagentProfile({
    id: 'tirion-fixer',
    name: 'Tirion fixer',
    command: tirion,
    args: [
      '-C', args.workspaceDir,
      '--prompt', `@${args.promptPath}`,
      '--build-provider-profile', process.env.FIXER_PROFILE ?? 'google',
      '--build-base-model', process.env.FIXER_MODEL ?? 'gemini-3-flash-preview',
      '--reasoning-effort', 'low',
      '--access', 'workspace',
      '--prompt-permission-mode', 'fail-on-ask',
      '--max-model-requests', process.env.FIXER_MAX_REQUESTS ?? '12',
      '--format', 'jsonl'
    ],
    env: { HOME: process.env.HOME ?? '', PATH: createFixedEnv().PATH ?? '' },
    timeoutMs: 15 * 60 * 1000
  });
  const runner = new CommandSubagentRunner({ defaultTimeoutMs: 15 * 60 * 1000 });
  const result = await runner.run({ task: args.prompt, profile, sandbox: new LocalSandbox(args.workspaceDir) });
  writeJsonlRecord(join(args.job.jobStateDir, fixerJsonlName), subagentRunResultToJson(result));
  return { exitCode: result.exitCode, changedFiles: changedFiles(args.workspaceDir) };
}

export function writeFixerPrompt(args: FixerContext): string {
  return [
    '# Fixer prompt',
    '',
    `Test id: ${args.job.testId}`,
    `Test file: ${args.testFile}`,
    `Workspace: ${args.workspaceDir}`,
    `Repro rate: ${args.repro.reproRate}`,
    '',
    'Failure messages:',
    ...(args.repro.messages.length > 0 ? args.repro.messages.map((message) => `- ${message}`) : ['- none']),
    '',
    'Analyst result:',
    `- cause: ${args.analyst.cause}`,
    `- evidence: ${args.analyst.evidence || 'n/a'}`,
    `- plan: ${args.analyst.plan || 'n/a'}`,
    '',
    'Rules:',
    ...fixerRules.map((rule) => `- ${rule}`)
  ].join('\n');
}

export async function runFixer(job: FixJobInput, workspaceDir: string, testFile: string, repro: ReproSummary, analyst: AnalystResult, fixer?: (ctx: FixerContext) => Promise<void>): Promise<{ exitCode: number; changedFiles: string[]; promptPath: string }> {
  ensureDir(job.jobStateDir);
  const promptPath = join(job.jobStateDir, fixerPromptName);
  const prompt = writeFixerPrompt({ job, workspaceDir, testFile, promptPath, prompt: '', repro, analyst });
  writeFileSync(promptPath, `${prompt}\n`, 'utf8');
  if (fixer === undefined) {
    const result = await defaultFixerRun({ job, workspaceDir, testFile, promptPath, prompt, repro, analyst });
    return { ...result, promptPath };
  }
  await fixer({ job, workspaceDir, testFile, promptPath, prompt, repro, analyst });
  const changed = changedFiles(workspaceDir);
  writeJsonlRecord(join(job.jobStateDir, fixerJsonlName), {
    id: 'fixer',
    profileId: 'injected-fixer',
    profileName: 'Injected fixer',
    runtime: 'custom',
    status: 'succeeded',
    command: 'injected-fixer',
    args: [],
    cwd: workspaceDir,
    startedAt: new Date().toISOString(),
    endedAt: new Date().toISOString(),
    durationMs: 0,
    exitCode: 0,
    stdout: '',
    stderr: '',
    timedOut: false,
    cancelled: false,
    timeoutMs: 0,
    summary: 'injected fixer completed',
    evidence: {
      commandLine: [],
      sandboxMode: 'local',
      taskPreview: prompt.slice(0, 200),
      stdoutPreview: '',
      stderrPreview: '',
      stdoutBytes: 0,
      stderrBytes: 0
    },
    metadata: { injected: true }
  } as JsonValue);
  return { exitCode: 0, changedFiles: changed, promptPath };
}

function collectFailureMessages(runsDir: string, testId: string): string[] {
  return uniqueMessages(readRunFiles(runsDir), testId);
}

const assertionPattern = /\b(?:assert|expect)\b/;
const disablingPattern = /\.skip\b|\bskip\s*:|\.only\b|\btodo\b/i;

export function guardFixDiff(args: { workspaceDir: string; testFile: string; baseSha?: string }): { ok: boolean; reason?: string } {
  const base = args.baseSha ?? 'HEAD';
  const diff = git(['diff', '--name-only', base], args.workspaceDir).split(/\r?\n/).filter(Boolean);
  if (diff.length === 0) return { ok: false, reason: 'the fixer changed nothing' };
  if (diff.length !== 1 || diff[0] !== args.testFile) return { ok: false, reason: 'diff must touch only the target test file' };
  const patch = gitRaw(['diff', base, '--', args.testFile], args.workspaceDir).toString('utf8').split(/\r?\n/);
  const added = patch.filter((line) => line.startsWith('+') && !line.startsWith('+++'));
  const removed = patch.filter((line) => line.startsWith('-') && !line.startsWith('---'));
  if (added.some((line) => disablingPattern.test(line))) return { ok: false, reason: 'diff adds a skip/only/todo' };
  // Rewriting an assertion is allowed; ending up with fewer assertions is not.
  const assertionsRemoved = removed.filter((line) => assertionPattern.test(line)).length;
  const assertionsAdded = added.filter((line) => assertionPattern.test(line)).length;
  if (assertionsRemoved > assertionsAdded) return { ok: false, reason: 'diff removes an assertion' };
  const statusLines = readStatusLines(args.workspaceDir);
  const untracked = statusLines.filter((line) => line.startsWith('?? '));
  const allowedUntracked = new Set(['?? .omega-json-reporter.mjs']);
  const rejected = untracked.filter((line) => !allowedUntracked.has(line));
  if (rejected.length > 0) return { ok: false, reason: `unexpected files: ${rejected.join(', ')}` };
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

export function fixOutcomeFromError(message: string): FixJobOutcome {
  if (message === 'not-reproduced') return { outcome: 'not-reproduced', reason: message };
  if (message.startsWith('rejected-by-guard: ')) return { outcome: 'rejected-by-guard', reason: message.slice('rejected-by-guard: '.length) };
  if (message.startsWith('not-verified: ')) return { outcome: 'not-verified', reason: message.slice('not-verified: '.length) };
  return { outcome: 'gate-unknown', reason: message };
}

function buildFixTools(options: FixRunnerOptions): {
  prepare: ReturnType<typeof tool>;
  reproduce: ReturnType<typeof tool>;
  reproTally: ReturnType<typeof tool>;
  gateRepro: ReturnType<typeof tool>;
  analystInput: ReturnType<typeof tool>;
  analystParse: ReturnType<typeof tool>;
  fixer: ReturnType<typeof tool>;
  guard: ReturnType<typeof tool>;
  verifyTally: ReturnType<typeof tool>;
  summary: ReturnType<typeof tool>;
} {
  const prepare = tool({
    name: 'fix_prepare',
    description: 'Prepare a fix workspace, initialize git when the target was copied locally, and return the workspace and test file.',
    inputSchema: {
      type: 'object',
      properties: {
        jobId: { type: 'string' },
        target: targetSchema,
        testId: { type: 'string' },
        baselineFailing: { type: 'array', items: { type: 'string' } },
        jobStateDir: { type: 'string' },
        workspaceRoot: { type: 'string' }
      },
      required: ['jobId', 'target', 'testId', 'baselineFailing', 'jobStateDir', 'workspaceRoot'],
      additionalProperties: false
    },
    execute: (input) => {
      const job = input as unknown as FixJobInput;
      const dir = workspaceDir(job);
      rmSync(dir, { recursive: true, force: true });
      ensureWorkspace(job, dir);
      // The guard diffs against this commit, so a fixer that commits on its own cannot hide changes.
      const baseSha = git(['rev-parse', 'HEAD'], dir).trim();
      return { workspaceDir: dir, testFile: getTestFile(job.testId), baseSha } as unknown as JsonValue;
    }
  });

  const reproduce = tool({
    name: 'fix_run',
    description: 'Run the suite once for either the reproduce or verify phase.',
    inputSchema: {
      type: 'object',
      properties: {
        target: targetSchema,
        workspaceDir: { type: 'string' },
        runsDir: { type: 'string' },
        runIndex: { type: 'number' }
      },
      required: ['target', 'workspaceDir', 'runsDir', 'runIndex'],
      additionalProperties: false
    },
    execute: (input) => {
      const typed = input as unknown as { target: HuntTarget; workspaceDir: string; runsDir: string; runIndex: number };
      return runSuiteOnce({ target: typed.target, workspaceDir: typed.workspaceDir, runsDir: typed.runsDir, runIndex: typed.runIndex }) as unknown as JsonValue;
    }
  });

  const reproTally = tool({
    name: 'fix_repro_tally',
    description: 'Summarize the reproduce run history for the target test.',
    inputSchema: {
      type: 'object',
      properties: {
        jobStateDir: { type: 'string' },
        testId: { type: 'string' }
      },
      required: ['jobStateDir', 'testId'],
      additionalProperties: false
    },
    execute: (input) => {
      const jobStateDir = input.jobStateDir as string;
      const testId = input.testId as string;
      const runs = readRunFiles(join(jobStateDir, 'repro'));
      return summarizeReproRuns(runs, testId) as unknown as JsonValue;
    }
  });

  const gateRepro = tool({
    name: 'fix_gate',
    description: 'Stop when the target test did not reproduce.',
    inputSchema: {
      type: 'object',
      properties: {
        failures: { type: 'number' }
      },
      required: ['failures'],
      additionalProperties: false
    },
    execute: (input) => {
      const failures = input.failures as number;
      if (failures === 0) throw new Error('not-reproduced');
      return { ok: true } as unknown as JsonValue;
    }
  });

  const analystInput = tool({
    name: 'fix_analyst_input',
    description: 'Build the analyst prompt from the reproduce summary and a test-file excerpt.',
    inputSchema: {
      type: 'object',
      properties: {
        testId: { type: 'string' },
        workspaceDir: { type: 'string' },
        testFile: { type: 'string' },
        reproRate: { type: 'number' },
        messages: { type: 'array', items: { type: 'string' } }
      },
      required: ['testId', 'workspaceDir', 'testFile', 'reproRate', 'messages'],
      additionalProperties: false
    },
    execute: (input) => {
      const job = input as unknown as { testId: string; workspaceDir: string; testFile: string; reproRate: number; messages: string[] };
      return { prompt: buildAnalystPrompt({ testId: job.testId, workspaceDir: job.workspaceDir, testFile: job.testFile, repro: { reproRate: job.reproRate, failures: 0, runs: 0, messages: job.messages } }) } as unknown as JsonValue;
    }
  });

  const analystParse = tool({
    name: 'fix_analyst_parse',
    description: 'Parse the analyst response, falling back to unknown when the JSON is malformed.',
    inputSchema: {
      type: 'object',
      properties: {
        content: { type: 'string' }
      },
      required: ['content'],
      additionalProperties: false
    },
    execute: (input) => parseAnalystResponse(input.content as string) as unknown as JsonValue
  });

  const fixer = tool({
    name: 'fix_fixer',
    description: 'Run the fixer against the workspace and save the prompt and subagent result.',
    inputSchema: {
      type: 'object',
      properties: {
        jobId: { type: 'string' },
        testId: { type: 'string' },
        workspaceDir: { type: 'string' },
        testFile: { type: 'string' },
        jobStateDir: { type: 'string' },
        reproRate: { type: 'number' },
        messages: { type: 'array', items: { type: 'string' } },
        cause: { type: 'string' },
        evidence: { type: 'string' },
        plan: { type: 'string' }
      },
      required: ['jobId', 'testId', 'workspaceDir', 'testFile', 'jobStateDir', 'reproRate', 'messages', 'cause', 'evidence', 'plan'],
      additionalProperties: false
    },
    execute: async (input) => {
      const job = input as unknown as FixJobInput & { workspaceDir: string; testFile: string; reproRate: number; messages: string[]; cause: FlakeCause; evidence: string; plan: string };
      const repro: ReproSummary = { reproRate: job.reproRate, failures: 0, runs: 0, messages: job.messages };
      const analyst: AnalystResult = { cause: job.cause, evidence: job.evidence, plan: job.plan };
      const result = await runFixer(job, job.workspaceDir, job.testFile, repro, analyst, options.fixer);
      return { exitCode: result.exitCode, changedFiles: result.changedFiles } as unknown as JsonValue;
    }
  });

  const guard = tool({
    name: 'fix_guard',
    description: 'Reject fixes that change anything other than the target test file or add unsupported files.',
    inputSchema: {
      type: 'object',
      properties: {
        workspaceDir: { type: 'string' },
        testFile: { type: 'string' },
        baseSha: { type: 'string' }
      },
      required: ['workspaceDir', 'testFile', 'baseSha'],
      additionalProperties: false
    },
    execute: (input) => {
      const summary = guardFixDiff(input as unknown as { workspaceDir: string; testFile: string; baseSha: string });
      if (!summary.ok) throw new Error(`rejected-by-guard: ${summary.reason ?? 'unknown reason'}`);
      return { ok: true } as unknown as JsonValue;
    }
  });

  const verifyTallyTool = tool({
    name: 'fix_verify_tally',
    description: 'Summarize the verify run history and enforce the baseline-failure check.',
    inputSchema: {
      type: 'object',
      properties: {
        jobStateDir: { type: 'string' },
        targetTest: { type: 'string' },
        baselineFailing: { type: 'array', items: { type: 'string' } }
      },
      required: ['jobStateDir', 'targetTest', 'baselineFailing'],
      additionalProperties: false
    },
    execute: (input) => {
      const jobStateDir = input.jobStateDir as string;
      const targetTest = input.targetTest as string;
      const baselineFailing = input.baselineFailing as string[];
      const reproduce = readRunFiles(join(jobStateDir, 'repro'));
      const verifyRuns = readRunFiles(join(jobStateDir, 'verify'));
      const summary = verifyTally({ targetTest, baselineFailing, reproduce, verify: verifyRuns });
      if (!summary.ok) throw new Error(`not-verified: ${summary.reason ?? 'unknown reason'}`);
      return { reproRate: reproduce.length === 0 ? 0 : reproduce.filter((run) => run.failedTests.some((entry) => entry.id === targetTest)).length / reproduce.length, pAtOldRate: summary.pAtOldRate, verifyRuns } as unknown as JsonValue;
    }
  });

  const summary = tool({
    name: 'fix_summary',
    description: 'Merge the analyst, reproduce summary, and verify tally into the final fix outcome.',
    inputSchema: {
      type: 'object',
      properties: {
        analyst: {
          type: 'object',
          properties: {
            cause: { type: 'string' },
            evidence: { type: 'string' },
            plan: { type: 'string' }
          },
          required: ['cause', 'evidence', 'plan'],
          additionalProperties: false
        },
        repro: {
          type: 'object',
          properties: {
            reproRate: { type: 'number' },
            failures: { type: 'number' },
            runs: { type: 'number' },
            messages: { type: 'array', items: { type: 'string' } }
          },
          required: ['reproRate', 'failures', 'runs', 'messages'],
          additionalProperties: false
        },
        verify: {
          type: 'object',
          properties: {
            reproRate: { type: 'number' },
            pAtOldRate: { type: 'number' },
            verifyRuns: { type: 'array', items: { type: 'object' } }
          },
          required: ['reproRate', 'pAtOldRate', 'verifyRuns'],
          additionalProperties: false
        }
      },
      required: ['analyst', 'repro', 'verify'],
      additionalProperties: false
    },
    execute: (input) => {
      const payload = input as unknown as { analyst: AnalystResult; repro: ReproSummary; verify: VerifySummary };
      return {
        outcome: 'verified',
        cause: payload.analyst.cause,
        evidence: payload.analyst.evidence,
        plan: payload.analyst.plan,
        reproRate: payload.repro.reproRate,
        pAtOldRate: payload.verify.pAtOldRate
      } as unknown as JsonValue;
    }
  });

  return { prepare, reproduce, reproTally, gateRepro, analystInput, analystParse, fixer, guard, verifyTally: verifyTallyTool, summary };
}

function ensureWorkspace(job: FixJobInput, dir: string): void {
  rmSync(dir, { recursive: true, force: true });
  ensureDir(dir);
  prepareWorkspace(job.target, dir);
  ensureBaselineGitRepo(dir);
  gitRaw(['checkout', '-B', `nightshift/${job.jobId}`], dir);
}

function analystAgentSpec(): ReturnType<typeof agent> {
  return agent({ name: 'fix analyst', instructions: 'Return strict JSON with cause, evidence, and plan.', model: analystModelId });
}

export function createFixWorkflow(job?: FixJobInput) {
  const reproRuns = Number(process.env.REPRO_RUNS ?? '12');
  const verifyRuns = Number(process.env.VERIFY_RUNS ?? '30');
  const workflowId = job ? `fix-${job.jobId}` : 'fix-workflow';
  const workflowName = job ? `Fix ${job.jobId}` : 'Fix workflow';
  const steps = [inputStep()];
  steps.push(toolStep('prepare', 'fix_prepare', { arguments: { jobId: '{{input.jobId}}', target: '{{input.target}}', testId: '{{input.testId}}', baselineFailing: '{{input.baselineFailing}}', jobStateDir: '{{input.jobStateDir}}', workspaceRoot: '{{input.workspaceRoot}}' } }));
  for (let index = 1; index <= reproRuns; index += 1) {
    const id = `reproduce_${String(index).padStart(2, '0')}`;
    steps.push(toolStep(id, 'fix_run', { arguments: { target: '{{input.target}}', workspaceDir: '{{nodes.prepare.content.workspaceDir}}', runsDir: '{{input.jobStateDir}}/repro', runIndex: index } }));
  }
  steps.push(toolStep('repro_tally', 'fix_repro_tally', { arguments: { jobStateDir: '{{input.jobStateDir}}', testId: '{{input.testId}}' } }));
  steps.push(toolStep('gate_repro', 'fix_gate', { arguments: { failures: '{{nodes.repro_tally.content.failures}}' } }));
  steps.push(toolStep('analyst_input', 'fix_analyst_input', { arguments: { testId: '{{input.testId}}', workspaceDir: '{{nodes.prepare.content.workspaceDir}}', testFile: '{{nodes.prepare.content.testFile}}', reproRate: '{{nodes.repro_tally.content.reproRate}}', messages: '{{nodes.repro_tally.content.messages}}' } }));
  steps.push(agentStep('analyst', analystAgentSpec(), { inline: true, inputFrom: 'nodes.analyst_input.content.prompt' }));
  steps.push(toolStep('analyst_parse', 'fix_analyst_parse', { arguments: { content: '{{nodes.analyst.content}}' } }));
  steps.push(toolStep('fixer', 'fix_fixer', { arguments: { jobId: '{{input.jobId}}', testId: '{{input.testId}}', workspaceDir: '{{nodes.prepare.content.workspaceDir}}', testFile: '{{nodes.prepare.content.testFile}}', jobStateDir: '{{input.jobStateDir}}', reproRate: '{{nodes.repro_tally.content.reproRate}}', messages: '{{nodes.repro_tally.content.messages}}', cause: '{{nodes.analyst_parse.content.cause}}', evidence: '{{nodes.analyst_parse.content.evidence}}', plan: '{{nodes.analyst_parse.content.plan}}' } }));
  steps.push(toolStep('guard', 'fix_guard', { arguments: { workspaceDir: '{{nodes.prepare.content.workspaceDir}}', testFile: '{{nodes.prepare.content.testFile}}', baseSha: '{{nodes.prepare.content.baseSha}}' } }));
  for (let index = 1; index <= verifyRuns; index += 1) {
    const id = `verify_${String(index).padStart(3, '0')}`;
    steps.push(toolStep(id, 'fix_run', { arguments: { target: '{{input.target}}', workspaceDir: '{{nodes.prepare.content.workspaceDir}}', runsDir: '{{input.jobStateDir}}/verify', runIndex: index } }));
  }
  steps.push(toolStep('verify_tally', 'fix_verify_tally', { arguments: { jobStateDir: '{{input.jobStateDir}}', targetTest: '{{input.testId}}', baselineFailing: '{{input.baselineFailing}}' } }));
  steps.push(toolStep('fix_summary', 'fix_summary', { arguments: { analyst: '{{nodes.analyst_parse.content}}', repro: '{{nodes.repro_tally.content}}', verify: '{{nodes.verify_tally.content}}' } }));
  steps.push(outputStep('output', { inputFrom: 'nodes.fix_summary.content' }));
  return defineWorkflow({ id: workflowId, name: workflowName, steps }).workflow;
}

export function createFixRunner(options: FixRunnerOptions = {}) {
  const model = normalizeAnalystModel(options.model ?? createModel());
  const tools = new ToolRegistry();
  const fixTools = buildFixTools({ ...options, model });
  tools.register(fixTools.prepare);
  tools.register(fixTools.reproduce);
  tools.register(fixTools.reproTally);
  tools.register(fixTools.gateRepro);
  tools.register(fixTools.analystInput);
  tools.register(fixTools.analystParse);
  tools.register(fixTools.fixer);
  tools.register(fixTools.guard);
  tools.register(fixTools.verifyTally);
  tools.register(fixTools.summary);
  const providers = new ProviderRegistry().register(model);
  const runtime = new OmegaRuntime({ tools, providers });
  return new AgentWorkflowRunner({ runtime });
}

export function fixWorkflowTools(options: FixRunnerOptions = {}) {
  return buildFixTools(options);
}

function normalizeAnalystModel(model: ModelProvider): ModelProvider {
  return model.id === analystModelId ? model : { ...model, id: analystModelId };
}

export const fixWorkflowInternals = {
  collectFailureMessages,
  fixOutcomeFromError,
  guardFixDiff,
  parseAnalystResponse,
  runFixer,
  summarizeReproRuns,
  verifyTally,
  writeFixerPrompt
};

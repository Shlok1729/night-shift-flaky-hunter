import { existsSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import {
  AgentWorkflowRunner,
  OmegaRuntime,
  ProviderRegistry,
  ToolRegistry,
  type AgentWorkflowStreamEventHandler,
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
  outcome: 'not-reproduced' | 'fixer-failed' | 'rejected-by-guard' | 'not-verified' | 'merge-ready' | 'blocked-by-sonar' | 'gate-unknown' | 'error';
  reason?: string;
  cause?: FlakeCause;
  evidence?: string;
  plan?: string;
  reproRate?: number;
  pAtOldRate?: number;
  prUrl?: string;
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
  onEvent?: AgentWorkflowStreamEventHandler;
  fixer?: (ctx: FixerContext) => Promise<void>;
  publisher?: (ctx: PublisherContext) => Promise<PublisherResult>;
  fetchGate?: typeof fetch;
}

interface PublisherContext {
  workspaceDir: string;
  baseSha: string;
  testId: string;
  target: HuntTarget;
  jobId: string;
  analyst: AnalystResult;
  repro: ReproSummary;
  verify: VerifySummary;
  jobStateDir: string;
}

interface PublisherResult {
  prNumber: number;
  prUrl: string;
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
const fixedGh = ['/opt/homebrew/bin/gh', '/usr/local/bin/gh', '/usr/bin/gh'].find((binary) => existsSync(binary));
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

function fixedBinary(name: 'git' | 'gh'): string {
  const binary = name === 'git' ? fixedGit : fixedGh;
  if (binary !== undefined) return binary;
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

function writeJsonlRecord(path: string, record: JsonValue): void {
  writeFileSync(path, `${JSON.stringify(record)}\n`, 'utf8');
}

const defaultFixerChain = 'google:gemini-3.8-flash,google:gemini-flash-latest,google:gemini-3-flash-preview,google:gemini-3.5-flash-lite';

// "profile:model" entries tried in order. A free-tier model that is out of daily quota fails fast,
// so the next one gets the job. Paid models are only used if FIXER_CHAIN names them.
export function fixerChain(env: NodeJS.ProcessEnv = process.env): Array<{ profile: string; model: string }> {
  const raw = env.FIXER_CHAIN ?? (env.FIXER_MODEL ? `${env.FIXER_PROFILE ?? 'google'}:${env.FIXER_MODEL}` : defaultFixerChain);
  return raw.split(',').map((entry) => entry.trim()).filter(Boolean).flatMap((entry) => {
    const split = entry.indexOf(':');
    return split > 0 ? [{ profile: entry.slice(0, split), model: entry.slice(split + 1) }] : [];
  });
}

/** Files the fixer changed: compared with the commit recorded in prepare, ignoring untouched setup changes. */
export function fixerChangedFiles(workspaceDir: string): string[] {
  const basePath = join(workspaceDir, baseShaFile);
  const base = existsSync(basePath) ? readFileSync(basePath, 'utf8').trim() : 'HEAD';
  return git(['diff', '--name-only', base], workspaceDir).split(/\r?\n/).filter(Boolean).filter((path) => !isUnchangedSetupFile(workspaceDir, path));
}

async function defaultFixerRun(args: FixerContext): Promise<{ exitCode: number; changedFiles: string[] }> {
  const tirion = process.env.TIRION_BIN ?? '/Users/shlok/.local/bin/tirion';
  const runner = new CommandSubagentRunner({ defaultTimeoutMs: 15 * 60 * 1000 });
  const attempts: JsonValue[] = [];
  let exitCode = 1;
  for (const { profile: providerProfile, model } of fixerChain()) {
    const profile = createShellSubagentProfile({
      id: 'tirion-fixer',
      name: `Tirion fixer (${providerProfile}:${model})`,
      command: tirion,
      args: [
        '-C', args.workspaceDir,
        '--prompt', `@${args.promptPath}`,
        '--build-provider-profile', providerProfile,
        '--build-base-model', model,
        '--reasoning-effort', 'low',
        '--access', 'workspace',
        '--prompt-permission-mode', 'fail-on-ask',
        '--max-model-requests', process.env.FIXER_MAX_REQUESTS ?? '12',
        '--format', 'jsonl'
      ],
      env: { HOME: process.env.HOME ?? '', PATH: createFixedEnv().PATH ?? '' },
      timeoutMs: 15 * 60 * 1000
    });
    const result = await runner.run({ task: args.prompt, profile, sandbox: new LocalSandbox(args.workspaceDir) });
    attempts.push(subagentRunResultToJson(result));
    exitCode = result.exitCode;
    // Stop at the first model that finished, or that changed something (guard and verify judge the change).
    if (result.exitCode === 0 || fixerChangedFiles(args.workspaceDir).length > 0) break;
  }
  writeFileSync(join(args.job.jobStateDir, fixerJsonlName), attempts.map((attempt) => JSON.stringify(attempt)).join('\n') + '\n', 'utf8');
  return { exitCode, changedFiles: fixerChangedFiles(args.workspaceDir) };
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
  const changed = fixerChangedFiles(workspaceDir);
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

const setupChangesFile = join('.git', 'night-shift-setup-changes.json');
const baseShaFile = join('.git', 'night-shift-base-sha');

// Setup (npm install, generate-pem, ...) can modify tracked files such as package-lock.json before the
// fixer runs. Record them with their content hash so the guard can tell setup changes from fixer changes.
export function recordSetupChanges(workspaceDir: string): void {
  const changed = git(['diff', '--name-only', 'HEAD'], workspaceDir).split(/\r?\n/).filter(Boolean);
  const hashes = Object.fromEntries(changed.map((path) => [path, git(['hash-object', '--', path], workspaceDir).trim()]));
  writeFileSync(join(workspaceDir, setupChangesFile), `${JSON.stringify(hashes)}\n`, 'utf8');
}

function isUnchangedSetupFile(workspaceDir: string, path: string): boolean {
  const recordPath = join(workspaceDir, setupChangesFile);
  if (!existsSync(recordPath)) return false;
  const hashes = JSON.parse(readFileSync(recordPath, 'utf8')) as Record<string, string>;
  const recorded = hashes[path];
  return recorded !== undefined && existsSync(join(workspaceDir, path)) && git(['hash-object', '--', path], workspaceDir).trim() === recorded;
}

export function guardFixDiff(args: { workspaceDir: string; testFile: string; baseSha?: string }): { ok: boolean; reason?: string } {
  const base = args.baseSha ?? 'HEAD';
  const diff = git(['diff', '--name-only', base], args.workspaceDir).split(/\r?\n/).filter(Boolean).filter((path) => !isUnchangedSetupFile(args.workspaceDir, path));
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
  if (message.startsWith('fixer-failed: ')) return { outcome: 'fixer-failed', reason: message.slice('fixer-failed: '.length) };
  if (message.startsWith('not-verified: ')) return { outcome: 'not-verified', reason: message.slice('not-verified: '.length) };
  if (message.startsWith('publish-refused: ')) return { outcome: 'error', reason: message };
  return { outcome: 'error', reason: message };
}

function formatPercent(value: number): string {
  return `${(value * 100).toFixed(2)}%`;
}

function extractResultMessage(value: unknown): string {
  if (typeof value === 'string') return value;
  if (value && typeof value === 'object') {
    const record = value as Record<string, unknown>;
    if (typeof record.message === 'string') return record.message;
    if (typeof record.error === 'string') return record.error;
    if (typeof record.reason === 'string') return record.reason;
    try {
      return JSON.stringify(value);
    } catch {
      return 'unknown error';
    }
  }
  return 'unknown error';
}

function githubRepoName(repo: string): string {
  const prefix = 'https://github.com/Shlok1729/';
  if (!repo.startsWith(prefix)) throw new Error(`publish-refused: ${repo}`);
  const name = repo.slice(prefix.length).replace(/(?:\.git)?\/?$/, '');
  if (name.length === 0 || name.includes('/')) throw new Error(`publish-refused: ${repo}`);
  return name;
}

function buildPrBody(args: { testId: string; analyst: AnalystResult; repro: ReproSummary; verify: VerifySummary }): string {
  const verifyFailed = args.verify.verifyRuns.filter((run) => run.failedTests.some((entry) => entry.id === args.testId)).length;
  return [
    `Test id: ${args.testId}`,
    `Cause: ${args.analyst.cause}`,
    `Evidence: ${args.analyst.evidence || 'n/a'}`,
    `Plan: ${args.analyst.plan || 'n/a'}`,
    `Repro rate: ${args.repro.failures} of ${args.repro.runs} runs (${formatPercent(args.repro.reproRate)})`,
    `Verify result: ${verifyFailed} of ${args.verify.verifyRuns.length} failed`,
    `pAtOldRate: ${formatPercent(args.verify.pAtOldRate)}`,
    'Fixed by Tirion (headless), orchestrated by Omega. Nothing is merged by the agent.'
  ].join('\n');
}

function assertIsFork(repoName: string): void {
  // The prefix check alone would also accept this project's own repo; only forks may receive PRs.
  const isFork = execFileSync(fixedBinary('gh'), ['api', `repos/Shlok1729/${repoName}`, '--jq', '.fork'], { encoding: 'utf8', env: createFixedEnv() }).trim();
  if (isFork !== 'true') throw new Error(`publish-refused: Shlok1729/${repoName} is not a fork`);
}

async function defaultPublishFix(args: PublisherContext): Promise<PublisherResult> {
  const repoName = githubRepoName(args.target.repo);
  assertIsFork(repoName);
  const commitMessage = `fix(test): stabilize ${getTestName(args.testId)} [night-shift]`;
  const body = buildPrBody({ testId: args.testId, analyst: args.analyst, repro: args.repro, verify: args.verify });
  const bodyPath = join(args.jobStateDir, 'pr-body.md');
  ensureDir(args.jobStateDir);
  writeFileSync(bodyPath, `${body}\n`, 'utf8');
  gitRaw(['reset', '--soft', args.baseSha], args.workspaceDir);
  gitRaw(['add', '--', getTestFile(args.testId)], args.workspaceDir);
  gitRaw(['-c', 'user.name=night-shift', '-c', 'user.email=night-shift@users.noreply.github.com', 'commit', '-m', commitMessage], args.workspaceDir);
  gitRaw(['push', '--force', '-u', 'origin', `nightshift/${args.jobId}`], args.workspaceDir);
  const repo = `Shlok1729/${repoName}`;
  const existing = JSON.parse(execFileSync(fixedBinary('gh'), ['pr', 'list', '--repo', repo, '--head', `nightshift/${args.jobId}`, '--json', 'number,url'], { cwd: args.workspaceDir, encoding: 'utf8', env: createFixedEnv() }).trim() || '[]') as Array<{ number: number; url: string }>;
  const existingMatch = existing[0];
  if (existingMatch !== undefined) return { prNumber: existingMatch.number, prUrl: existingMatch.url };
  const createArgs = ['pr', 'create', '--repo', repo, '--base', args.target.prBase ?? args.target.branch ?? 'main', '--head', `nightshift/${args.jobId}`, '--title', commitMessage, '--body-file', bodyPath];
  execFileSync(fixedBinary('gh'), createArgs, { cwd: args.workspaceDir, encoding: 'utf8', env: createFixedEnv() });
  const created = JSON.parse(execFileSync(fixedBinary('gh'), ['pr', 'list', '--repo', repo, '--head', `nightshift/${args.jobId}`, '--json', 'number,url'], { cwd: args.workspaceDir, encoding: 'utf8', env: createFixedEnv() }).trim() || '[]') as Array<{ number: number; url: string }>;
  const match = created[0];
  if (match !== undefined) return { prNumber: match.number, prUrl: match.url };
  throw new Error('publish-refused: could not determine pull request number');
}

async function defaultSonarGate(args: { target: HuntTarget; prNumber: number }, fetchGate: typeof fetch = fetch): Promise<FixJobOutcome> {
  const projectKey = args.target.sonarKey;
  if (projectKey === undefined || projectKey.length === 0) return { outcome: 'gate-unknown', reason: 'missing sonar key' };
  const pollMs = Number(process.env.SONAR_POLL_MS ?? '60000');
  const timeoutMs = Number(process.env.SONAR_TIMEOUT_MS ?? '1800000');
  const pollDelay = Number.isFinite(pollMs) && pollMs > 0 ? pollMs : 60000;
  const timeout = Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : 1800000;
  const deadline = Date.now() + timeout;
  const url = `https://sonarcloud.io/api/qualitygates/project_status?projectKey=${encodeURIComponent(projectKey)}&pullRequest=${encodeURIComponent(String(args.prNumber))}`;
  while (true) {
    try {
      const response = await fetchGate(url);
      if (response.ok) {
        const payload = await response.json() as { projectStatus?: { status?: string } };
        const status = payload.projectStatus?.status;
        if (status === 'OK') return { outcome: 'merge-ready' };
        if (status === 'ERROR') return { outcome: 'blocked-by-sonar', reason: 'sonar status ERROR' };
        if (status !== 'NONE') return { outcome: 'gate-unknown', reason: `sonar status ${status ?? 'missing'}` };
      } else {
        return { outcome: 'gate-unknown', reason: `sonar status ${response.status}` };
      }
    } catch (error) {
      return { outcome: 'gate-unknown', reason: String(error) };
    }
    if (Date.now() >= deadline) return { outcome: 'gate-unknown', reason: 'sonar gate timeout' };
    await new Promise((resolve) => setTimeout(resolve, pollDelay));
  }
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
  publish: ReturnType<typeof tool>;
  sonarGate: ReturnType<typeof tool>;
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
      recordSetupChanges(dir);
      writeFileSync(join(dir, baseShaFile), `${baseSha}\n`, 'utf8');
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
      if (result.changedFiles.length === 0) throw new Error(`fixer-failed: no change (exit ${result.exitCode}); see fixer.jsonl`);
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

  const publish = tool({
    name: 'fix_publish',
    description: 'Publish the fixed test change as a pull request and reuse an existing PR when present.',
    inputSchema: {
      type: 'object',
      properties: {
        workspaceDir: { type: 'string' },
        baseSha: { type: 'string' },
        testId: { type: 'string' },
        target: targetSchema,
        jobId: { type: 'string' },
        jobStateDir: { type: 'string' },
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
      required: ['workspaceDir', 'baseSha', 'testId', 'target', 'jobId', 'jobStateDir', 'analyst', 'repro', 'verify'],
      additionalProperties: false
    },
    execute: async (input) => {
      const job = input as unknown as PublisherContext;
      const publisher = options.publisher ?? defaultPublishFix;
      return await publisher(job) as unknown as JsonValue;
    }
  });

  const sonarGate = tool({
    name: 'fix_sonar_gate',
    description: 'Poll SonarCloud until the gate is known for the published pull request.',
    inputSchema: {
      type: 'object',
      properties: {
        target: targetSchema,
        prNumber: { type: 'number' }
      },
      required: ['target', 'prNumber'],
      additionalProperties: false
    },
    execute: async (input) => {
      const job = input as unknown as { target: HuntTarget; prNumber: number };
      return await defaultSonarGate(job, options.fetchGate ?? fetch) as unknown as JsonValue;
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
        },
        publish: {
          type: 'object',
          properties: {
            prNumber: { type: 'number' },
            prUrl: { type: 'string' }
          },
          required: ['prNumber', 'prUrl'],
          additionalProperties: false
        },
        gate: {
          type: 'object',
          properties: {
            outcome: { type: 'string' },
            reason: { type: 'string' }
          },
          required: ['outcome'],
          additionalProperties: false
        }
      },
      required: ['analyst', 'repro', 'verify', 'publish', 'gate'],
      additionalProperties: false
    },
    execute: (input) => {
      const payload = input as unknown as { analyst: AnalystResult; repro: ReproSummary; verify: VerifySummary; publish: PublisherResult; gate: FixJobOutcome };
      return {
        outcome: payload.gate.outcome,
        reason: payload.gate.reason,
        cause: payload.analyst.cause,
        evidence: payload.analyst.evidence,
        plan: payload.analyst.plan,
        reproRate: payload.repro.reproRate,
        pAtOldRate: payload.verify.pAtOldRate,
        prUrl: payload.publish.prUrl
      } as unknown as JsonValue;
    }
  });

  return { prepare, reproduce, reproTally, gateRepro, analystInput, analystParse, fixer, guard, verifyTally: verifyTallyTool, publish, sonarGate, summary };
}

function ensureWorkspace(job: FixJobInput, dir: string): void {
  rmSync(dir, { recursive: true, force: true });
  ensureDir(dir);
  prepareWorkspace(job.target, dir);
  ensureBaselineGitRepo(dir);
  gitRaw(['checkout', '-B', `nightshift/${job.jobId}`], dir);
}

function analystAgentSpec(): ReturnType<typeof agent> {
  // tools: [] matters: without it a lone agent in a workflow is offered every registered tool, and a real
  // run saw the analyst call fix_prepare and fix_fixer on its own. The analyst only reads and answers.
  return agent({ name: 'fix analyst', instructions: 'Return strict JSON with cause, evidence, and plan.', model: analystModelId, tools: [] });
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
  steps.push(toolStep('publish', 'fix_publish', { arguments: { workspaceDir: '{{nodes.prepare.content.workspaceDir}}', baseSha: '{{nodes.prepare.content.baseSha}}', testId: '{{input.testId}}', target: '{{input.target}}', jobId: '{{input.jobId}}', jobStateDir: '{{input.jobStateDir}}', analyst: '{{nodes.analyst_parse.content}}', repro: '{{nodes.repro_tally.content}}', verify: '{{nodes.verify_tally.content}}' } }));
  steps.push(toolStep('sonar_gate', 'fix_sonar_gate', { arguments: { target: '{{input.target}}', prNumber: '{{nodes.publish.content.prNumber}}' } }));
  steps.push(toolStep('fix_summary', 'fix_summary', { arguments: { analyst: '{{nodes.analyst_parse.content}}', repro: '{{nodes.repro_tally.content}}', verify: '{{nodes.verify_tally.content}}', publish: '{{nodes.publish.content}}', gate: '{{nodes.sonar_gate.content}}' } }));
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
  tools.register(fixTools.publish);
  tools.register(fixTools.sonarGate);
  tools.register(fixTools.summary);
  const providers = new ProviderRegistry().register(model);
  const runtime = new OmegaRuntime({ tools, providers });
  return new AgentWorkflowRunner({ runtime, ...(options.onEvent ? { onEvent: options.onEvent } : {}) });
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

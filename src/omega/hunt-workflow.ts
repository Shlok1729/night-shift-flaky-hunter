import { cpSync, existsSync, realpathSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { execFileSync, spawnSync } from 'node:child_process';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  AgentWorkflowRunner,
  OmegaRuntime,
  ToolRegistry,
  defineWorkflow,
  inputStep,
  outputStep,
  tool,
  toolStep,
  type AgentWorkflowStreamEventHandler,
  type JsonValue
} from '@future-agi/omega-core';
import { appendJsonLine } from '../lib/jsonl.js';
import { ensureDir } from '../lib/paths.js';

export interface HuntTarget {
  name: string;
  repo: string;
  branch?: string;
  prBase?: string;
  setup?: string[][];
  testArgs?: string[];
  testGlobs?: string[];
  sonarKey?: string;
  nodeOptions?: string;
}

export interface HuntWorkflowInput {
  target: HuntTarget;
  workspaceRoot: string;
  executionLogPath: string;
  jobStateDir: string;
}

export interface TestOutcome {
  id: string;
  status: 'passed' | 'failed';
  message?: string;
}

export interface SuiteRunResult {
  rerunIndex: number;
  passed: number;
  failed: number;
  total: number;
  failedTests: Array<{ id: string; message: string }>;
}

export interface HuntTallyResult {
  flakyTests: Array<{ id: string; failed: number; runs: number; messages: string[] }>;
  alwaysFailing: string[];
}

const reportFile = '.omega-json-reporter.mjs';
const reporterSource = `import { Transform } from 'node:stream';\nconst text = (value) => (value && typeof value === 'object' && 'message' in value ? String(value.message) : value === undefined ? undefined : String(value));\nexport default class JsonReporter extends Transform {\n  constructor() { super({ objectMode: true }); }\n  _transform(chunk, _encoding, callback) {\n    if (chunk.type === 'test:pass' || chunk.type === 'test:fail') {\n      const { name, file, details } = chunk.data;\n      const error = details?.error;\n      const out = { type: chunk.type, name, file, details: { type: details?.type, ...(error ? { error: { message: text(error.cause) ?? text(error) } } : {}) } };\n      this.push(JSON.stringify(out) + '\\n');\n    }\n    callback();\n  }\n}\n`;
const fixedPath = [dirname(process.execPath), '/usr/bin', '/bin', '/usr/sbin', '/sbin', '/opt/homebrew/bin', '/usr/local/bin'].join(':');
const fixedBinaries = {
  git: ['/usr/bin/git', '/opt/homebrew/bin/git', '/usr/local/bin/git'].find((binary) => existsSync(binary)),
  npm: join(dirname(process.execPath), 'npm')
} as const;

function requireBinary(name: 'git' | 'npm', binary: string | undefined): string {
  if (binary !== undefined) return binary;
  throw new Error(`Unable to find fixed ${name} binary`);
}

export function createFixedEnv(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const { PATH: _ignoredPath, ...baseEnv } = process.env;
  return { ...baseEnv, ...extra, PATH: fixedPath };
}

function isLocalRepo(repo: string): boolean {
  return repo === 'local' || existsSync(repo) || /^(?:\.|\/|[A-Za-z]:[\\/])/.test(repo);
}

function fixtureSource(repo: string): string {
  return repo === 'local' ? resolve(dirname(fileURLToPath(import.meta.url)), '../fixtures/flaky-sample') : repo;
}

function workspaceDirFor(target: HuntTarget, workspaceRoot: string): string {
  return join(workspaceRoot, target.name);
}

function writeReporter(workspaceDir: string): string {
  const path = join(workspaceDir, reportFile);
  writeFileSync(path, reporterSource, 'utf8');
  return path;
}

function findTestFiles(workspaceDir: string): string[] {
  const entries = readdirSync(workspaceDir, { withFileTypes: true });
  return entries.filter((entry) => entry.isFile() && /\.(?:test|spec)\.(?:mjs|js|cjs|ts)$/.test(entry.name)).map((entry) => entry.name).sort();
}

function detectFramework(workspaceDir: string): string {
  const pkgPath = join(workspaceDir, 'package.json');
  const pkg = JSON.parse(readFileSync(pkgPath, 'utf8')) as { scripts?: Record<string, string> };
  const script = pkg.scripts?.test ?? '';
  if (/vitest/i.test(script)) return 'vitest';
  if (/mocha/i.test(script)) return 'mocha';
  if (/jest/i.test(script)) return 'jest';
  if (/node\s+--test/i.test(script) || findTestFiles(workspaceDir).some((file) => file.endsWith('.test.mjs'))) return 'node:test';
  return 'unknown';
}

function copyTarget(target: HuntTarget, workspaceDir: string): void {
  rmSync(workspaceDir, { recursive: true, force: true });
  ensureDir(workspaceDir);
  const source = fixtureSource(target.repo);
  if (isLocalRepo(source)) {
    cpSync(source, workspaceDir, { recursive: true });
    return;
  }
  const branch = target.branch ?? 'main';
  execFileSync(requireBinary('git', fixedBinaries.git), ['clone', '--depth', '1', '--branch', branch, source, workspaceDir], { stdio: 'pipe' });
}

function installDependencies(workspaceDir: string): void {
  execFileSync(requireBinary('npm', fixedBinaries.npm), ['install', '--ignore-scripts', '--no-audit', '--no-fund'], { cwd: workspaceDir, stdio: 'pipe', env: createFixedEnv() });
}

function runSetupCommands(target: HuntTarget, workspaceDir: string): void {
  for (const command of target.setup ?? []) {
    if (command[0] !== 'npm') throw new Error('Only npm setup commands are supported');
    execFileSync(requireBinary('npm', fixedBinaries.npm), command.slice(1), { cwd: workspaceDir, stdio: 'pipe', env: createFixedEnv() });
  }
}

export function prepareWorkspace(target: HuntTarget, workspaceDir: string): void {
  copyTarget(target, workspaceDir);
  installDependencies(workspaceDir);
  runSetupCommands(target, workspaceDir);
  writeReporter(workspaceDir);
}

function runTimeoutMs(): number {
  const value = Number(process.env.RUN_TIMEOUT_MS ?? '600000');
  return Number.isFinite(value) && value > 0 ? value : 600000;
}

const groupLauncher = '/usr/bin/perl';

function killProcessGroup(pid: number | undefined): void {
  if (pid === undefined || pid <= 0) return;
  try {
    process.kill(-pid, 'SIGKILL');
  } catch {
    // No process left in the group: the normal case.
  }
}

function runNodeTest(workspaceDir: string, rerunIndex: number, testArgs: string[], testGlobs: string[], runsDir: string, nodeOptions?: string): SuiteRunResult {
  ensureDir(runsDir);
  // NODE_OPTIONS reaches the per-file child processes that node --test spawns; CLI flags do not.
  const env = createFixedEnv({ FLAKY_SAMPLE_SEED: String(rerunIndex), ...(nodeOptions ? { NODE_OPTIONS: nodeOptions } : {}) });
  const args = ['--test', ...testArgs, `--test-reporter=./${reportFile}`, ...testGlobs];
  // A hung test file (open socket, 0% CPU) never ends on its own; --test-timeout only covers single tests.
  // SIGTERM makes node --test stop its per-file children and still report the cancelled tests as failures.
  // The suite runs in its own process group (perl setpgrp, then exec node), so after the run every
  // leftover per-file test process can be killed with the group. A real shift froze the machine when
  // such leftovers piled up across timed-out runs.
  const command = existsSync(groupLauncher) ? groupLauncher : process.execPath;
  const commandArgs = command === groupLauncher ? ['-e', 'setpgrp(0, 0); exec @ARGV or die', process.execPath, ...args] : args;
  const result = spawnSync(command, commandArgs, { cwd: workspaceDir, encoding: 'utf8', env, maxBuffer: 256 * 1024 * 1024, timeout: runTimeoutMs(), killSignal: 'SIGTERM' });
  killProcessGroup(command === groupLauncher ? result.pid : undefined);
  const timedOut = (result.error as NodeJS.ErrnoException | undefined)?.code === 'ETIMEDOUT';
  if (result.error && !timedOut) throw result.error;
  const failedTests: Array<{ id: string; message: string }> = [];
  const realWorkspaceDir = realpathSync(workspaceDir);
  let passed = 0;
  let failed = 0;
  for (const line of (result.stdout ?? '').trim().split('\n').filter(Boolean)) {
    const event = JSON.parse(line) as { type: string; name?: string; file?: string; details?: { type?: string; error?: { message?: string } } };
    if (event.details?.type === 'suite') continue;
    const id = event.file && event.name ? `${relative(realWorkspaceDir, event.file)}::${event.name}` : event.name ?? 'unnamed';
    if (event.type === 'test:pass') passed += 1;
    if (event.type === 'test:fail') {
      failed += 1;
      const message = event.details?.error?.message ?? 'unknown failure';
      failedTests.push({ id, message: message.slice(0, 300) });
    }
  }
  const record = { rerunIndex, passed, failed, total: passed + failed, failedTests, ...(timedOut ? { timedOut: true } : {}) };
  writeFileSync(join(runsDir, `rerun_${String(rerunIndex).padStart(3, '0')}.json`), `${JSON.stringify(record, null, 2)}\n`, 'utf8');
  return record;
}

export function runSuiteOnce(args: { target: HuntTarget; workspaceDir: string; runsDir: string; runIndex: number }): SuiteRunResult {
  return runNodeTest(args.workspaceDir, args.runIndex, args.target.testArgs ?? [], args.target.testGlobs ?? [], args.runsDir, args.target.nodeOptions);
}

function runSuite(args: { target: HuntTarget; workspaceRoot: string; executionLogPath: string; jobStateDir: string; rerunIndex: number; }): SuiteRunResult {
  const workspaceDir = workspaceDirFor(args.target, args.workspaceRoot);
  ensureDir(dirname(args.executionLogPath));
  ensureDir(join(args.jobStateDir, 'runs'));
  if (!existsSync(join(workspaceDir, reportFile))) writeReporter(workspaceDir);
  const alreadyExecuted = (() => {
    try {
      return readFileSync(args.executionLogPath, 'utf8').split('\n').some((line) => line && JSON.parse(line).rerunIndex === args.rerunIndex);
    } catch {
      return false;
    }
  })();
  if (!alreadyExecuted) {
    appendJsonLine(args.executionLogPath, { timestamp: new Date().toISOString(), target: args.target.name, rerunIndex: args.rerunIndex });
  }
  return runNodeTest(workspaceDir, args.rerunIndex, args.target.testArgs ?? [], args.target.testGlobs ?? [], join(args.jobStateDir, 'runs'), args.target.nodeOptions);
}

function readRunFile(path: string): SuiteRunResult {
  return JSON.parse(readFileSync(path, 'utf8')) as SuiteRunResult;
}

// node:test also reports a failing file as a pseudo-test named after the file; its real tests are listed separately.
function isFileLevelId(id: string): boolean {
  const [file, name] = id.split('::');
  return file !== undefined && file === name;
}

export function tallyRuns(args: { jobStateDir: string; runs?: Record<string, string>; }): HuntTallyResult {
  const runDir = join(args.jobStateDir, 'runs');
  const paths = args.runs ? Object.values(args.runs) : readdirSync(runDir).filter((entry) => entry.endsWith('.json')).map((entry) => join(runDir, entry));
  // A run that reported no tests at all (crash, setup failure) says nothing about flakiness.
  const summaries = paths.map((path) => readRunFile(path)).filter((summary) => summary.total > 0);
  if (summaries.length === 0) return { flakyTests: [], alwaysFailing: [] };
  const counts = new Map<string, { failed: number; messages: string[]; seenMessages: Set<string> }>();
  for (const summary of summaries) {
    for (const failure of summary.failedTests) {
      const record = counts.get(failure.id) ?? { failed: 0, messages: [], seenMessages: new Set<string>() };
      record.failed += 1;
      if (record.seenMessages.size < 3 && !record.seenMessages.has(failure.message)) {
        record.seenMessages.add(failure.message);
        record.messages.push(failure.message);
      }
      counts.set(failure.id, record);
    }
  }
  const totalRuns = summaries.length;
  const flakyTests = [...counts.entries()].filter(([id, record]) => record.failed < totalRuns && !isFileLevelId(id)).map(([id, record]) => ({ id, failed: record.failed, runs: totalRuns, messages: record.messages }));
  flakyTests.sort((left, right) => left.id.localeCompare(right.id));
  const alwaysFailing = [...counts.entries()].filter(([, record]) => record.failed > 0 && record.failed === totalRuns).map(([id]) => id).sort((left, right) => left.localeCompare(right));
  return { flakyTests, alwaysFailing };
}

// Shared JSON schema for a hunt target, used by every tool that receives one.
export const targetSchema = {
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

const scoutTool = tool({
  name: 'hunt_scout',
  description: 'Clone or copy a target into the workspace, install dependencies, detect the framework, and run the suite once.',
  inputSchema: {
    type: 'object',
    properties: {
      target: targetSchema,
      workspaceRoot: { type: 'string' },
      executionLogPath: { type: 'string' },
      jobStateDir: { type: 'string' }
    },
    required: ['target', 'workspaceRoot', 'executionLogPath', 'jobStateDir'],
    additionalProperties: false
  },
  execute: (input) => {
    const typed = input.target as unknown as HuntTarget;
    const workspaceRoot = input.workspaceRoot as string;
    const executionLogPath = input.executionLogPath as string;
    const jobStateDir = input.jobStateDir as string;
    const workspaceDir = workspaceDirFor(typed, workspaceRoot);
    prepareWorkspace(typed, workspaceDir);
    const initial = runSuite({ target: typed, workspaceRoot, executionLogPath, jobStateDir, rerunIndex: 0 });
    return { workspaceDir, initial, framework: detectFramework(workspaceDir) } as unknown as JsonValue;
  }
});

const rerunTool = tool({
  name: 'hunt_rerun',
  description: 'Run a target suite once and return per-test outcomes for a single rerun.',
  inputSchema: {
    type: 'object',
    properties: {
      target: targetSchema,
      workspaceRoot: { type: 'string' },
      executionLogPath: { type: 'string' },
      jobStateDir: { type: 'string' },
      rerunIndex: { type: 'number' }
    },
    required: ['target', 'workspaceRoot', 'executionLogPath', 'jobStateDir', 'rerunIndex'],
    additionalProperties: false
  },
  execute: (input) => {
    const target = input.target as unknown as HuntTarget;
    const workspaceRoot = input.workspaceRoot as string;
    const executionLogPath = input.executionLogPath as string;
    const jobStateDir = input.jobStateDir as string;
    const rerunIndex = input.rerunIndex as number;
    return runSuite({ target, workspaceRoot, executionLogPath, jobStateDir, rerunIndex }) as unknown as JsonValue;
  }
});

const tallyTool = tool({
  name: 'hunt_tally',
  description: 'Count passes and failures per test and mark tests flaky when they passed and failed at least once.',
  inputSchema: {
    type: 'object',
    properties: {
      jobStateDir: { type: 'string' }
    },
    required: ['jobStateDir'],
    additionalProperties: false
  },
  execute: (input) => {
    const jobStateDir = input.jobStateDir as string;
    return tallyRuns({ jobStateDir }) as unknown as JsonValue;
  }
});

export function createHuntWorkflow(target: HuntTarget, reruns: number) {
  const steps = [inputStep()];
  steps.push(toolStep('scout', 'hunt_scout', { arguments: { target: target as unknown as JsonValue, workspaceRoot: '{{input.workspaceRoot}}', executionLogPath: '{{input.executionLogPath}}', jobStateDir: '{{input.jobStateDir}}' } }));
  const runPaths: Record<string, string> = {};
  for (let index = 1; index <= reruns; index += 1) {
    const id = `rerun_${String(index).padStart(3, '0')}`;
    steps.push(toolStep(id, 'hunt_rerun', { arguments: { target: target as unknown as JsonValue, workspaceRoot: '{{input.workspaceRoot}}', executionLogPath: '{{input.executionLogPath}}', jobStateDir: '{{input.jobStateDir}}', rerunIndex: index } }));
    runPaths[id] = `{{nodes.${id}.content}}`;
  }
  steps.push(toolStep('tally', 'hunt_tally', { arguments: { jobStateDir: '{{input.jobStateDir}}' } }));
  steps.push(outputStep('output', { inputFrom: 'nodes.tally.content' }));
  return defineWorkflow({ id: `hunt-${target.name}`, name: `Hunt ${target.name}`, steps }).workflow;
}

export function createHuntRunner(options: { onEvent?: AgentWorkflowStreamEventHandler } = {}) {
  const tools = new ToolRegistry();
  tools.register(scoutTool);
  tools.register(rerunTool);
  tools.register(tallyTool);
  const runtime = new OmegaRuntime({ tools });
  // One superstep per step; a 100-rerun hunt needs more than Omega's default of 64.
  return new AgentWorkflowRunner({ runtime, maxSupersteps: 1000, ...(options.onEvent ? { onEvent: options.onEvent } : {}) });
}

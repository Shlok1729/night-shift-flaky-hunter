import { cpSync, existsSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { execFileSync, spawnSync } from 'node:child_process';
import { dirname, join, resolve } from 'node:path';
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
}

export interface HuntWorkflowInput {
  target: HuntTarget;
  workspaceRoot: string;
  executionLogPath: string;
}

export interface TestOutcome {
  name: string;
  status: 'passed' | 'failed';
}

export interface SuiteRunResult {
  rerunIndex: number;
  shuffled: boolean;
  framework: string;
  workspaceDir: string;
  results: TestOutcome[];
  passed: number;
  failed: number;
}

export interface HuntTallyResult {
  target: HuntTarget;
  framework: string;
  workspaceDir: string;
  runs: Record<string, SuiteRunResult>;
  flakyTests: Array<{ name: string; passed: number; failed: number }>;
  counts: Record<string, { passed: number; failed: number }>;
}

const reportFile = '.omega-json-reporter.mjs';
const reporterSource = `import { Transform } from 'node:stream';\nexport default class JsonReporter extends Transform {\n  constructor() { super({ objectMode: true }); }\n  _transform(chunk, _encoding, callback) {\n    this.push(JSON.stringify({ type: chunk.type, ...chunk.data }) + '\\n');\n    callback();\n  }\n}\n`;
const fixedPath = [dirname(process.execPath), '/usr/bin', '/bin', '/usr/sbin', '/sbin', '/opt/homebrew/bin', '/usr/local/bin'].join(':');
const fixedBinaries = {
  git: ['/usr/bin/git', '/opt/homebrew/bin/git', '/usr/local/bin/git'].find((binary) => existsSync(binary)),
  npm: join(dirname(process.execPath), 'npm')
} as const;

function requireBinary(name: 'git' | 'npm', binary: string | undefined): string {
  if (binary !== undefined) return binary;
  throw new Error(`Unable to find fixed ${name} binary`);
}

function createFixedEnv(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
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

function shuffle<T>(items: readonly T[], seed: number): T[] {
  const out = [...items];
  let state = (seed || 1) >>> 0;
  for (let index = out.length - 1; index > 0; index -= 1) {
    state = (state * 1664525 + 1013904223) >>> 0;
    const swap = state % (index + 1);
    [out[index], out[swap]] = [out[swap] as T, out[index] as T];
  }
  return out;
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

function copyTarget(repo: string, workspaceDir: string): void {
  rmSync(workspaceDir, { recursive: true, force: true });
  ensureDir(workspaceDir);
  const source = fixtureSource(repo);
  if (isLocalRepo(source)) {
    cpSync(source, workspaceDir, { recursive: true });
    return;
  }
  execFileSync(requireBinary('git', fixedBinaries.git), ['clone', '--depth', '1', source, workspaceDir], { stdio: 'pipe' });
}

function installDependencies(workspaceDir: string): void {
  execFileSync(requireBinary('npm', fixedBinaries.npm), ['install', '--ignore-scripts', '--no-audit', '--no-fund'], { cwd: workspaceDir, stdio: 'pipe', env: createFixedEnv() });
}

function runNodeTest(workspaceDir: string, rerunIndex: number, shuffleOrder: boolean): SuiteRunResult {
  const files = findTestFiles(workspaceDir);
  const ordered = shuffleOrder ? shuffle(files, rerunIndex) : files;
  const env = createFixedEnv({ FLAKY_SAMPLE_SEED: String(rerunIndex) });
  const result = spawnSync(process.execPath, ['--test', '--test-reporter=./.omega-json-reporter.mjs', ...ordered], { cwd: workspaceDir, encoding: 'utf8', env });
  if (result.error) throw result.error;
  const runs: TestOutcome[] = [];
  for (const line of (result.stdout ?? '').trim().split('\n').filter(Boolean)) {
    const event = JSON.parse(line) as { type: string; name?: string };
    if (event.type === 'test:pass' || event.type === 'test:fail') runs.push({ name: event.name ?? 'unnamed', status: event.type === 'test:pass' ? 'passed' : 'failed' });
  }
  const passed = runs.filter((entry) => entry.status === 'passed').length;
  const failed = runs.filter((entry) => entry.status === 'failed').length;
  return { rerunIndex, shuffled: shuffleOrder, framework: 'node:test', workspaceDir, results: runs, passed, failed } as unknown as SuiteRunResult;
}

function runSuite(args: { target: HuntTarget; workspaceRoot: string; executionLogPath: string; rerunIndex: number; shuffle: boolean; }): SuiteRunResult {
  const workspaceDir = workspaceDirFor(args.target, args.workspaceRoot);
  ensureDir(dirname(args.executionLogPath));
  if (!existsSync(join(workspaceDir, reportFile))) writeReporter(workspaceDir);
  const alreadyExecuted = (() => {
    try {
      return readFileSync(args.executionLogPath, 'utf8').split('\n').some((line) => line && JSON.parse(line).rerunIndex === args.rerunIndex);
    } catch {
      return false;
    }
  })();
  if (!alreadyExecuted) {
    appendJsonLine(args.executionLogPath, { timestamp: new Date().toISOString(), target: args.target.name, rerunIndex: args.rerunIndex, shuffle: args.shuffle });
  }
  const framework = detectFramework(workspaceDir);
  if (framework !== 'node:test') {
    throw new Error(`Unsupported framework: ${framework}`);
  }
  return runNodeTest(workspaceDir, args.rerunIndex, args.shuffle);
}

function tallyRuns(args: { target: HuntTarget; workspaceDir: string; framework: string; runs: Record<string, SuiteRunResult>; }): HuntTallyResult {
  const counts: Record<string, { passed: number; failed: number }> = {};
  for (const run of Object.values(args.runs)) {
    for (const result of run.results) {
      const record = counts[result.name] ?? { passed: 0, failed: 0 };
      if (result.status === 'passed') record.passed += 1;
      else record.failed += 1;
      counts[result.name] = record;
    }
  }
  const flakyTests = Object.entries(counts).filter(([, record]) => record.passed >= 1 && record.failed >= 1).map(([name, record]) => ({ name, ...record }));
  flakyTests.sort((left, right) => left.name.localeCompare(right.name));
  return { target: args.target, framework: args.framework, workspaceDir: args.workspaceDir, runs: args.runs, flakyTests, counts } as unknown as HuntTallyResult;
}

const scoutTool = tool({
  name: 'hunt_scout',
  description: 'Clone or copy a target into the workspace, install dependencies, detect the framework, and run the suite once.',
  inputSchema: {
    type: 'object',
    properties: {
      target: {
        type: 'object',
        properties: {
          name: { type: 'string' },
          repo: { type: 'string' },
          branch: { type: 'string' },
          prBase: { type: 'string' }
        },
        required: ['name', 'repo'],
        additionalProperties: false
      },
      workspaceRoot: { type: 'string' },
      executionLogPath: { type: 'string' }
    },
    required: ['target', 'workspaceRoot', 'executionLogPath'],
    additionalProperties: false
  },
  execute: (input) => {
    const typed = input.target as unknown as HuntTarget;
    const workspaceRoot = input.workspaceRoot as string;
    const executionLogPath = input.executionLogPath as string;
    const workspaceDir = workspaceDirFor(typed, workspaceRoot);
    copyTarget(typed.repo, workspaceDir);
    installDependencies(workspaceDir);
    const framework = detectFramework(workspaceDir);
    const initial = runSuite({ target: typed, workspaceRoot, executionLogPath, rerunIndex: 0, shuffle: false });
    return { target: typed, workspaceDir, framework, initial } as unknown as JsonValue;
  }
});

const rerunTool = tool({
  name: 'hunt_rerun',
  description: 'Run a target suite once and return per-test outcomes for a single rerun.',
  inputSchema: {
    type: 'object',
    properties: {
      target: {
        type: 'object',
        properties: {
          name: { type: 'string' },
          repo: { type: 'string' },
          branch: { type: 'string' },
          prBase: { type: 'string' }
        },
        required: ['name', 'repo'],
        additionalProperties: false
      },
      workspaceRoot: { type: 'string' },
      executionLogPath: { type: 'string' },
      rerunIndex: { type: 'number' },
      shuffle: { type: 'boolean' }
    },
    required: ['target', 'workspaceRoot', 'executionLogPath', 'rerunIndex', 'shuffle'],
    additionalProperties: false
  },
  execute: (input) => {
    const target = input.target as unknown as HuntTarget;
    const workspaceRoot = input.workspaceRoot as string;
    const executionLogPath = input.executionLogPath as string;
    const rerunIndex = input.rerunIndex as number;
    const shuffle = input.shuffle as boolean;
    return runSuite({ target, workspaceRoot, executionLogPath, rerunIndex, shuffle }) as unknown as JsonValue;
  }
});

const tallyTool = tool({
  name: 'hunt_tally',
  description: 'Count passes and failures per test and mark tests flaky when they passed and failed at least once.',
  inputSchema: {
    type: 'object',
    properties: {
      target: {
        type: 'object',
        properties: {
          name: { type: 'string' },
          repo: { type: 'string' },
          branch: { type: 'string' },
          prBase: { type: 'string' }
        },
        required: ['name', 'repo'],
        additionalProperties: false
      },
      workspaceDir: { type: 'string' },
      framework: { type: 'string' },
      runs: { type: 'object' }
    },
    required: ['target', 'workspaceDir', 'framework', 'runs'],
    additionalProperties: false
  },
  execute: (input) => {
    const target = input.target as unknown as HuntTarget;
    const workspaceDir = input.workspaceDir as string;
    const framework = input.framework as string;
    const runs = input.runs as unknown as Record<string, SuiteRunResult>;
    return tallyRuns({ target, workspaceDir, framework, runs }) as unknown as JsonValue;
  }
});

export function createHuntWorkflow(target: HuntTarget, reruns: number) {
  const steps = [inputStep()];
  steps.push(toolStep('scout', 'hunt_scout', { arguments: { target: target as unknown as JsonValue, workspaceRoot: '{{input.workspaceRoot}}', executionLogPath: '{{input.executionLogPath}}' } }));
  const tallyRuns: Record<string, string> = { baseline: '{{nodes.scout.content.initial}}' };
  for (let index = 1; index <= reruns; index += 1) {
    const id = `rerun_${String(index).padStart(3, '0')}`;
    steps.push(toolStep(id, 'hunt_rerun', { arguments: { target: target as unknown as JsonValue, workspaceRoot: '{{input.workspaceRoot}}', executionLogPath: '{{input.executionLogPath}}', rerunIndex: index, shuffle: index % 2 === 1 } }));
    tallyRuns[id] = `{{nodes.${id}.content}}`;
  }
  steps.push(toolStep('tally', 'hunt_tally', { arguments: { target: target as unknown as JsonValue, workspaceDir: '{{nodes.scout.content.workspaceDir}}', framework: '{{nodes.scout.content.framework}}', runs: tallyRuns as unknown as JsonValue } }));
  steps.push(outputStep('output', { inputFrom: 'nodes.tally.content' }));
  return defineWorkflow({ id: `hunt-${target.name}`, name: `Hunt ${target.name}`, steps }).workflow;
}

export function createHuntRunner(options: { onEvent?: AgentWorkflowStreamEventHandler } = {}) {
  const tools = new ToolRegistry();
  tools.register(scoutTool);
  tools.register(rerunTool);
  tools.register(tallyTool);
  const runtime = new OmegaRuntime({ tools });
  return new AgentWorkflowRunner({ runtime, ...(options.onEvent ? { onEvent: options.onEvent } : {}) });
}

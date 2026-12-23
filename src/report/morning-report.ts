import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { FixJobOutcome } from '../omega/fix-workflow.js';
import type { SuiteRunResult } from '../omega/hunt-workflow.js';
import type { ShiftLogEntry } from '../shift/log.js';
import type { ShiftJob, ShiftState } from '../shift/supervisor.js';

export interface FlakyFact {
  id: string;
  failed: number;
  runs: number;
  messages: string[];
}

export interface TargetFact {
  name: string;
  runs: number;
  testsPerRun: number;
  testExecutions: number;
  timedOutRuns: number;
  flaky: FlakyFact[];
}

export interface FixFact {
  jobId: string;
  target: string;
  test: string;
  status: string;
  outcome?: FixJobOutcome;
  error?: string;
  sonarKey?: string;
  sonarNow?: { status: string; checkedAt: string };
}

export interface ShiftFacts {
  shiftId: string;
  startedAt: string;
  endedAt: string;
  hours: number;
  targets: TargetFact[];
  fixes: FixFact[];
  resumes: string[];
  failedJobs: Array<{ jobId: string; error: string }>;
  fallbacks: number;
}

function readJson<T>(path: string): T {
  return JSON.parse(readFileSync(path, 'utf8')) as T;
}

function readLog(path: string): ShiftLogEntry[] {
  if (!existsSync(path)) return [];
  return readFileSync(path, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line) as ShiftLogEntry);
}

function runFilesFor(stateDir: string, jobIds: string[]): SuiteRunResult[] {
  return jobIds.flatMap((jobId) => {
    const dir = join(stateDir, 'jobs', jobId, 'runs');
    if (!existsSync(dir)) return [];
    return readdirSync(dir).filter((name) => name.endsWith('.json')).map((name) => readJson<SuiteRunResult & { timedOut?: boolean }>(join(dir, name)));
  });
}

function isFileLevel(id: string): boolean {
  const [file, name] = id.split('::');
  return file === name;
}

/** Every failure of every run of a target, so a test seen in several rounds is counted once with all its runs. */
export function targetFact(name: string, runs: Array<SuiteRunResult & { timedOut?: boolean }>): TargetFact {
  const counted = runs.filter((run) => run.total > 0);
  const failures = new Map<string, FlakyFact>();
  for (const run of counted) {
    for (const failure of run.failedTests) {
      const fact = failures.get(failure.id) ?? { id: failure.id, failed: 0, runs: counted.length, messages: [] };
      fact.failed += 1;
      if (fact.messages.length < 2 && !fact.messages.includes(failure.message)) fact.messages.push(failure.message);
      failures.set(failure.id, fact);
    }
  }
  const flaky = [...failures.values()].filter((fact) => fact.failed < counted.length && !isFileLevel(fact.id)).sort((a, b) => b.failed - a.failed || a.id.localeCompare(b.id));
  return {
    name,
    runs: counted.length,
    testsPerRun: Math.max(0, ...counted.map((run) => run.total)),
    testExecutions: counted.reduce((sum, run) => sum + run.total, 0),
    timedOutRuns: runs.filter((run) => run.timedOut === true).length,
    flaky
  };
}

function fixFact(job: Extract<ShiftJob, { kind: 'fix' }>): FixFact {
  return { jobId: job.id, target: job.target.name, test: job.test, status: job.status, ...(job.outcome ? { outcome: job.outcome } : {}), ...(job.error ? { error: job.error } : {}), ...(job.target.sonarKey ? { sonarKey: job.target.sonarKey } : {}) };
}

export function collectShiftFacts(root: string): ShiftFacts {
  const stateDir = join(root, 'state');
  const state = readJson<ShiftState>(join(stateDir, 'shift.json'));
  const log = readLog(join(root, 'runs', state.shiftId, 'log.jsonl'));
  const endedAt = log.at(-1)?.timestamp ?? state.startedAt;
  const hunts = state.queue.filter((job): job is Extract<ShiftJob, { kind: 'hunt' }> => job.kind === 'hunt');
  const targetNames = [...new Set(hunts.map((job) => job.target.name))];
  return {
    shiftId: state.shiftId,
    startedAt: state.startedAt,
    endedAt,
    hours: (Date.parse(endedAt) - Date.parse(state.startedAt)) / 3_600_000,
    targets: targetNames.map((name) => targetFact(name, runFilesFor(stateDir, hunts.filter((job) => job.target.name === name).map((job) => job.id)))),
    fixes: state.queue.filter((job): job is Extract<ShiftJob, { kind: 'fix' }> => job.kind === 'fix').map(fixFact),
    resumes: log.filter((entry) => entry.scope === 'supervisor' && entry.message.startsWith('resumed job')).map((entry) => `${entry.timestamp} ${entry.message}`),
    failedJobs: log.filter((entry) => entry.message === 'job failed').map((entry) => ({ jobId: String(entry.details?.jobId ?? ''), error: String(entry.details?.error ?? '') })),
    fallbacks: log.filter((entry) => entry.scope === 'fallback').length
  };
}

const outcomeWords: Record<string, string> = {
  'merge-ready': 'fixed, verified, PR open, SonarQube gate passed (not merged: a human decides)',
  'blocked-by-sonar': 'fixed and verified, but the SonarQube gate failed on the PR',
  'gate-unknown': 'fixed and verified, PR open, the shift got no SonarQube verdict',
  'not-verified': 'Tirion changed the test, but it still failed in the verify runs',
  'rejected-by-guard': 'the guard rejected Tirion\'s change before any verify run',
  'fixer-failed': 'Tirion did not produce a change',
  'not-reproduced': 'no evidence that it fails, so nothing was changed',
  error: 'the job crashed'
};

function percent(value: number): string {
  return `${(value * 100).toFixed(1)}%`;
}

function headline(facts: ShiftFacts): string {
  const runs = facts.targets.reduce((sum, target) => sum + target.runs, 0);
  const executions = facts.targets.reduce((sum, target) => sum + target.testExecutions, 0);
  const flaky = facts.targets.reduce((sum, target) => sum + target.flaky.length, 0);
  const prs = facts.fixes.filter((fix) => fix.outcome?.prUrl).length;
  return `While you were away, Night Shift ran ${runs} full test suites (${executions.toLocaleString('en-US')} test executions) in ${facts.hours.toFixed(1)} hours, caught ${flaky} flaky test${flaky === 1 ? '' : 's'}, and opened ${prs} pull request${prs === 1 ? '' : 's'}.`;
}

function targetSection(target: TargetFact): string[] {
  const lines = [`### ${target.name}`, '', `${target.runs} full runs of ${target.testsPerRun} tests${target.timedOutRuns > 0 ? `, ${target.timedOutRuns} stopped by the 5-minute run limit` : ''}.`, ''];
  if (target.flaky.length === 0) return [...lines, 'No test failed in some runs and passed in others. Nothing to fix here, which is also good news.', ''];
  lines.push('| Test | Failed | Rate | What it said |', '|---|---|---|---|');
  for (const fact of target.flaky) {
    lines.push(`| \`${fact.id.replace(/\|/g, '\\|')}\` | ${fact.failed} of ${fact.runs} | ${percent(fact.failed / fact.runs)} | ${(fact.messages[0] ?? '').replace(/\s+/g, ' ').replace(/\|/g, '\\|').slice(0, 140)} |`);
  }
  return [...lines, ''];
}

function fixSection(fix: FixFact): string[] {
  const outcome = fix.outcome?.outcome ?? fix.status;
  const lines = [`### \`${fix.test}\``, '', `**Result:** ${outcomeWords[outcome] ?? outcome}.`];
  const details = fix.outcome;
  if (details?.cause) lines.push(`**Analyst's diagnosis:** ${details.cause}. ${details.evidence ?? ''}`.trimEnd());
  if (details?.reproRate !== undefined) lines.push(`**Failure rate in the hunt round that caught it:** ${percent(details.reproRate)}.`);
  if (details?.pAtOldRate !== undefined) lines.push(`**Chance the verify runs were clean by luck:** ${percent(details.pAtOldRate)}.`);
  if (details?.reason && outcome !== 'merge-ready') lines.push(`**Why it stopped:** ${details.reason}${details.reason.includes('404') ? ' (the shift asked before SonarCloud had analyzed the PR)' : ''}`);
  if (fix.sonarNow) lines.push(`**SonarQube gate on the PR, checked when this report was written (${fix.sonarNow.checkedAt}):** ${fix.sonarNow.status}`);
  if (fix.error) lines.push(`**Error:** ${fix.error}`);
  if (details?.prUrl) lines.push(`**Pull request:** ${details.prUrl}`);
  return [...lines, ''];
}

export function renderMarkdown(facts: ShiftFacts): string {
  const lines = ['# Night Shift morning report', '', `Shift \`${facts.shiftId}\`, ${facts.startedAt} to ${facts.endedAt} (UTC).`, '', `> ${headline(facts)}`, '', '## What the hunters found', ''];
  for (const target of facts.targets) lines.push(...targetSection(target));
  lines.push('## What the fixers did', '');
  if (facts.fixes.length === 0) lines.push('No fix jobs ran: there was no flaky test to fix.', '');
  for (const fix of facts.fixes) lines.push(...fixSection(fix));
  lines.push('## Bumps in the night', '');
  const bumps = [
    ...facts.resumes.map((line) => `- Restarted after an interruption: ${line} (the interrupted step ran again; finished steps did not).`),
    ...facts.failedJobs.map((job) => `- Job \`${job.jobId}\` failed: ${job.error}`),
    ...(facts.fallbacks > 0 ? [`- The model chain fell back to another model ${facts.fallbacks} time(s).`] : [])
  ];
  lines.push(...(bumps.length > 0 ? bumps : ['- None. A quiet night.']), '');
  lines.push('## Ground rules this shift kept', '', '- Pull requests only on our own forks, never upstream; nothing was merged by the agent.', '- Any fix is made by Tirion (headless), launched by Omega, and must pass a guard: only the flaky test\'s file, no skips, no deleted assertions.', '- Every number above comes from the run files in `state/jobs/` and the log in this folder.', '');
  return lines.join('\n');
}

function escapeHtml(text: string): string {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

function inlineMarkdown(text: string): string {
  return escapeHtml(text)
    .replace(/`([^`]+)`/g, '<code>$1</code>')
    .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
    .replace(/(https:\/\/[^\s<)]+)/g, '<a href="$1">$1</a>');
}

function tableRow(line: string, cell: 'th' | 'td'): string {
  const cells = line.slice(1, -1).split(/(?<!\\)\|/).map((part) => `<${cell}>${inlineMarkdown(part.trim().replace(/\\\|/g, '|'))}</${cell}>`);
  return `<tr>${cells.join('')}</tr>`;
}

function blockHtml(line: string): string | undefined {
  const blocks: Array<[string, (rest: string) => string]> = [
    ['### ', (rest) => `<h3>${inlineMarkdown(rest)}</h3>`],
    ['## ', (rest) => `<h2>${inlineMarkdown(rest)}</h2>`],
    ['# ', (rest) => `<h1>${inlineMarkdown(rest)}</h1>`],
    ['> ', (rest) => `<p class="lead">${inlineMarkdown(rest)}</p>`],
    ['- ', (rest) => `<li>${inlineMarkdown(rest)}</li>`]
  ];
  const match = blocks.find(([prefix]) => line.startsWith(prefix));
  if (match) return match[1](line.slice(match[0].length));
  return line.trim().length > 0 ? `<p>${inlineMarkdown(line)}</p>` : undefined;
}

/** A small markdown subset (headings, quotes, lists, tables, paragraphs) is enough for this report. */
export function renderHtml(markdown: string): string {
  const out: string[] = [];
  const lines = markdown.split('\n');
  let index = 0;
  while (index < lines.length) {
    const line = lines[index] ?? '';
    if (line.startsWith('| ')) {
      // Header row, separator row, then body rows.
      const rows = [tableRow(line, 'th')];
      index += 2;
      while ((lines[index] ?? '').startsWith('| ')) {
        rows.push(tableRow(lines[index] ?? '', 'td'));
        index += 1;
      }
      out.push(`<table>${rows.join('')}</table>`);
      continue;
    }
    const html = blockHtml(line);
    if (html !== undefined) out.push(html);
    index += 1;
  }
  const style = 'body{font:16px/1.55 system-ui,sans-serif;max-width:920px;margin:40px auto;padding:0 20px;color:#1d2433;background:#fbfaf7}h1{font-size:30px}h2{margin-top:36px;border-bottom:1px solid #ddd;padding-bottom:4px}.lead{font-size:19px;background:#eef2ff;border-left:4px solid #4f46e5;padding:12px 16px}table{border-collapse:collapse;width:100%;font-size:14px}th,td{border:1px solid #ddd;padding:6px 8px;text-align:left;vertical-align:top}th{background:#f1f1ee}code{background:#f1f1ee;padding:1px 4px;border-radius:3px;font-size:13px}li{margin:4px 0}';
  return `<!DOCTYPE html>\n<html lang="en"><head><meta charset="utf-8"><title>Night Shift morning report</title><style>${style}</style></head><body>\n${out.join('\n')}\n</body></html>\n`;
}

/** Asks SonarCloud for each pull request's gate now, so the report does not repeat a stale verdict. */
export async function addSonarStatus(facts: ShiftFacts, fetchGate: typeof fetch = fetch): Promise<void> {
  for (const fix of facts.fixes) {
    const prNumber = /\/pull\/(\d+)$/.exec(fix.outcome?.prUrl ?? '')?.[1];
    if (prNumber === undefined || fix.sonarKey === undefined) continue;
    const checkedAt = new Date().toISOString();
    try {
      const response = await fetchGate(`https://sonarcloud.io/api/qualitygates/project_status?projectKey=${encodeURIComponent(fix.sonarKey)}&pullRequest=${prNumber}`);
      const payload = response.ok ? await response.json() as { projectStatus?: { status?: string } } : undefined;
      fix.sonarNow = { status: payload?.projectStatus?.status ?? `not available (HTTP ${response.status})`, checkedAt };
    } catch (error) {
      fix.sonarNow = { status: `not available (${String(error)})`, checkedAt };
    }
  }
}

export async function writeMorningReport(root: string, fetchGate: typeof fetch = fetch): Promise<{ markdownPath: string; htmlPath: string }> {
  const facts = collectShiftFacts(root);
  await addSonarStatus(facts, fetchGate);
  const markdown = renderMarkdown(facts);
  const dir = join(root, 'runs', facts.shiftId);
  const markdownPath = join(dir, 'morning-report.md');
  const htmlPath = join(dir, 'morning-report.html');
  writeFileSync(markdownPath, markdown, 'utf8');
  writeFileSync(htmlPath, renderHtml(markdown), 'utf8');
  writeFileSync(join(dir, 'facts.json'), `${JSON.stringify(facts, null, 2)}\n`, 'utf8');
  return { markdownPath, htmlPath };
}

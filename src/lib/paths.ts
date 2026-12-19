import { mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';

export const ROOT = process.cwd();
export const STATE_DIR = join(ROOT, 'state');
export const RUNS_DIR = join(ROOT, 'runs');
export const WORKSPACES_DIR = join(ROOT, 'workspaces');

export function ensureDir(path: string): string {
  mkdirSync(path, { recursive: true });
  return path;
}

export function ensureParent(path: string): string {
  ensureDir(dirname(path));
  return path;
}

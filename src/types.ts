export type FlakeCause = 'timing' | 'test-order' | 'shared-state' | 'network' | 'randomness' | 'date-time' | 'unknown';

export type Framework = 'jest' | 'vitest' | 'mocha' | 'node:test' | 'unknown';

export interface TargetConfig {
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

export interface RunStepLog {
  timestamp: string;
  runId: string;
  target?: string;
  agent: string;
  stepId: string;
  event: string;
  outcome: string;
  durationMs: number;
  details?: Record<string, unknown>;
}

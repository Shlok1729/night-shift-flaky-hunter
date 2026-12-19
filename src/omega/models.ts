import { createModelRateLimiter, createProviderFromModel, type ModelFallbackInfo, type ModelProvider, withModelFallbacks, withModelRateLimit } from '@future-agi/omega-core';

export interface CreateModelOptions {
  env?: NodeJS.ProcessEnv;
  maxCallsPerHour?: number;
  onFallback?: (info: ModelFallbackInfo) => void;
}

function isPresent(value: string | undefined): value is string {
  return typeof value === 'string' && value.length > 0;
}

function buildProviders(env: NodeJS.ProcessEnv): ModelProvider[] {
  const providers: ModelProvider[] = [];
  if (isPresent(env.GEMINI_API_KEY)) {
    providers.push(createProviderFromModel('google:gemini-3.5-flash-lite', { env }));
  }
  if (isPresent(env.GROQ_API_KEY)) {
    providers.push(createProviderFromModel('groq:openai/gpt-oss-20b', { env }));
  }
  if (isPresent(env.OPENAI_API_KEY)) {
    providers.push(createProviderFromModel('openai:gpt-5.4-mini', { env }));
  }
  return providers;
}

export function createModel(options: CreateModelOptions = {}): ModelProvider {
  const env = options.env ?? process.env;
  const providers = buildProviders(env);
  if (providers.length === 0) {
    throw new Error('No model providers are configured; set GEMINI_API_KEY, GROQ_API_KEY, or OPENAI_API_KEY.');
  }
  const primary = providers[0];
  if (primary === undefined) {
    throw new Error('No model providers are configured; set GEMINI_API_KEY, GROQ_API_KEY, or OPENAI_API_KEY.');
  }
  const fallbacks = providers.slice(1);
  const chain = withModelFallbacks(primary, fallbacks, options.onFallback ? { onFallback: options.onFallback } : undefined);
  const maxCallsPerHour = options.maxCallsPerHour ?? Number(env.MAX_MODEL_CALLS_PER_HOUR ?? '60');
  const callsPerHour = Number.isFinite(maxCallsPerHour) && maxCallsPerHour > 0 ? maxCallsPerHour : 60;
  const limiter = createModelRateLimiter({ requestsPerSecond: callsPerHour / 3600, burst: Math.max(1, callsPerHour) });
  return withModelRateLimit(chain, limiter);
}

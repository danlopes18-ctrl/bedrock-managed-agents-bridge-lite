import type {
  BetaManagedAgentsCustomToolInputSchema,
  BetaManagedAgentsCustomToolParams,
} from '@anthropic-ai/sdk/resources/beta/agents/agents';
import {
  ConfigurationError,
  DEFAULT_TOOL_TIMEOUT_MS,
  MAX_TOOL_OUTPUT_CHARS,
  assertSafePublicUrl,
  createToolTimeoutSignal,
  truncateToolOutput,
} from './guardrails.js';

export const DEFAULT_APIMARKET_BASE_URL =
  'https://prod.api.market/api/v1/danlopes18/edge-web-intel-api';

export interface LiteBridgeTool<TInput = Record<string, unknown>> {
  readonly name: string;
  readonly description: string;
  readonly inputSchema: BetaManagedAgentsCustomToolInputSchema;
  readonly parse: (raw: unknown) => TInput;
  readonly execute: (input: TInput, context: { toolUseId: string; signal: AbortSignal }) => Promise<string>;
}

export function toBedrockCustomTools(
  tools: ReadonlyArray<LiteBridgeTool<any>>,
): Array<BetaManagedAgentsCustomToolParams> {
  return tools.map((t) => ({
    type: 'custom',
    name: t.name,
    description: t.description,
    input_schema: t.inputSchema,
  }));
}

export interface EdgeWebIntelLiteOptions {
  /** API.market key (`x-magicapi-key`). Free tier: https://api.market/store/danlopes18/edge-web-intel-api */
  apiMarketKey?: string;
  /** RapidAPI key (`x-rapidapi-key`). Requires `rapidApiHost`. */
  rapidApiKey?: string;
  /** RapidAPI host (`x-rapidapi-host`). */
  rapidApiHost?: string;
  /** Override base URL (defaults to API.market gateway or `https://<rapidApiHost>`). */
  baseUrl?: string;
  /** Timeout in ms (default 30_000, strictly < 300_000). */
  timeoutMs?: number;
  /** Optional custom fetch implementation. */
  fetchImpl?: typeof fetch;
}

/**
 * Lightweight fail-closed client for Edge Web Intel API v1.1.2 supporting
 * API.market (`x-magicapi-key`) and RapidAPI (`x-rapidapi-key` + `x-rapidapi-host`).
 */
export class EdgeWebIntelLiteClient {
  readonly baseUrl: string;
  readonly timeoutMs: number;
  private readonly headers: Record<string, string>;
  private readonly fetchImpl: typeof fetch;

  constructor(options: EdgeWebIntelLiteOptions) {
    if (options.apiMarketKey?.trim()) {
      this.baseUrl = (options.baseUrl?.trim() || DEFAULT_APIMARKET_BASE_URL).replace(/\/+$/, '');
      this.headers = { 'x-magicapi-key': options.apiMarketKey.trim() };
    } else if (options.rapidApiKey?.trim() && options.rapidApiHost?.trim()) {
      const host = options.rapidApiHost.trim();
      this.baseUrl = (options.baseUrl?.trim() || `https://${host}`).replace(/\/+$/, '');
      this.headers = {
        'x-rapidapi-key': options.rapidApiKey.trim(),
        'x-rapidapi-host': host,
      };
    } else {
      throw new ConfigurationError(
        'Missing Edge Web Intel API key. Provide apiMarketKey (APIMARKET_API_KEY) or rapidApiKey + rapidApiHost.',
      );
    }
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TOOL_TIMEOUT_MS;
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch;
  }

  static fromEnv(env: Record<string, string | undefined> = process.env): EdgeWebIntelLiteClient {
    return new EdgeWebIntelLiteClient({
      apiMarketKey: env['APIMARKET_API_KEY'],
      rapidApiKey: env['RAPIDAPI_KEY'],
      rapidApiHost: env['RAPIDAPI_HOST'],
      baseUrl: env['EDGE_API_BASE_URL'],
    });
  }

  async post(endpoint: '/v1/markdown' | '/v1/agent-search', body: Record<string, unknown>, signal?: AbortSignal): Promise<string> {
    const reqSignal = createToolTimeoutSignal(this.timeoutMs, signal);
    const res = await this.fetchImpl(`${this.baseUrl}${endpoint}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
        ...this.headers,
      },
      body: JSON.stringify(body),
      signal: reqSignal,
    });
    const text = await res.text();
    if (!res.ok) {
      throw new Error(`Edge Web Intel API ${endpoint} failed (HTTP ${res.status}): ${text.slice(0, 300)}`);
    }
    return truncateToolOutput(text, MAX_TOOL_OUTPUT_CHARS);
  }
}

/**
 * Creates the 2 essential Edge Web Intel API tools that replace Amazon Bedrock's
 * blocked `web_fetch` and `web_search` (HTTP 400):
 *  1. `web_read_markdown` (`/v1/markdown`)
 *  2. `web_agent_search`  (`/v1/agent-search` — 4-Tier Cascade Discovery + BM25)
 */
export function createEdgeWebTools(client: EdgeWebIntelLiteClient): [
  LiteBridgeTool<{ url: string }>,
  LiteBridgeTool<{ url: string; query: string; max_chunks?: number }>,
] {
  const webReadMarkdown: LiteBridgeTool<{ url: string }> = {
    name: 'web_read_markdown',
    description:
      'Fetch any public web page as clean LLM-ready Markdown with token count via Edge Web Intel API (/v1/markdown). Drop-in replacement for web_fetch (blocked with HTTP 400 on Amazon Bedrock).',
    inputSchema: {
      type: 'object',
      properties: {
        url: { type: 'string', description: 'Public http:// or https:// URL to convert into Markdown.' },
      },
      required: ['url'],
    },
    parse: (raw) => {
      const obj = asObj(raw, 'web_read_markdown');
      const url = typeof obj['url'] === 'string' ? obj['url'].trim() : '';
      if (!url) throw new RangeError('web_read_markdown: "url" must be a non-empty string.');
      return { url };
    },
    execute: async (input, ctx) => {
      const safeUrl = assertSafePublicUrl(input.url).toString();
      return client.post('/v1/markdown', { url: safeUrl }, ctx.signal);
    },
  };

  const webAgentSearch: LiteBridgeTool<{ url: string; query: string; max_chunks?: number }> = {
    name: 'web_agent_search',
    description:
      'Execute 4-Tier Cascade Discovery search (/.well-known/search -> Accept: text/markdown -> /llms.txt -> HTML-to-Markdown + BM25) via Edge Web Intel API (/v1/agent-search). Replaces web_search blocked on Amazon Bedrock.',
    inputSchema: {
      type: 'object',
      properties: {
        url: { type: 'string', description: 'Target website or docs URL.' },
        query: { type: 'string', description: 'Focused search query.' },
        max_chunks: { type: 'integer', minimum: 1, maximum: 15, description: 'Max ranked chunks (default 5).' },
      },
      required: ['url', 'query'],
    },
    parse: (raw) => {
      const obj = asObj(raw, 'web_agent_search');
      const url = typeof obj['url'] === 'string' ? obj['url'].trim() : '';
      const query = typeof obj['query'] === 'string' ? obj['query'].trim() : '';
      if (!url) throw new RangeError('web_agent_search: "url" must be a non-empty string.');
      if (!query) throw new RangeError('web_agent_search: "query" must be a non-empty string.');
      const maxChunks = obj['max_chunks'];
      if (maxChunks !== undefined && (typeof maxChunks !== 'number' || !Number.isInteger(maxChunks) || maxChunks < 1 || maxChunks > 15)) {
        throw new RangeError('web_agent_search: "max_chunks" must be an integer between 1 and 15.');
      }
      return { url, query, max_chunks: maxChunks };
    },
    execute: async (input, ctx) => {
      const safeUrl = assertSafePublicUrl(input.url).toString();
      const body: Record<string, unknown> = { url: safeUrl, query: input.query };
      if (input.max_chunks !== undefined) body['max_chunks'] = input.max_chunks;
      return client.post('/v1/agent-search', body, ctx.signal);
    },
  };

  return [webReadMarkdown, webAgentSearch];
}

function asObj(raw: unknown, name: string): Record<string, unknown> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new RangeError(`${name}: expected a JSON object input.`);
  }
  return raw as Record<string, unknown>;
}

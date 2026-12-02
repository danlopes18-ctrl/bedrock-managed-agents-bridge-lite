import http from 'node:http';
import type { AddressInfo } from 'node:net';
import AnthropicBedrock from '@anthropic-ai/bedrock-sdk';
import { StorageNotReadyError } from '@anthropic-ai/sdk/resources/shared';
import { afterEach, describe, expect, it } from 'vitest';
import {
  AsyncSemaphore,
  BedrockSessionToolBridge,
  ConfigurationError,
  EdgeWebIntelLiteClient,
  MAX_TOOL_OUTPUT_CHARS,
  SsrfBlockedError,
  assertSafePublicUrl,
  createEdgeWebTools,
  toBedrockCustomTools,
} from '../src/index.js';

const servers: http.Server[] = [];

afterEach(async () => {
  while (servers.length > 0) {
    const s = servers.pop()!;
    await new Promise<void>((resolve) => s.close(() => resolve()));
  }
});

async function startHttpServer(handler: http.RequestListener): Promise<string> {
  const srv = http.createServer(handler);
  await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', () => resolve()));
  servers.push(srv);
  const addr = srv.address() as AddressInfo;
  return `http://127.0.0.1:${addr.port}`;
}

function readJson(req: http.IncomingMessage): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      resolve(raw ? JSON.parse(raw) : undefined);
    });
    req.on('error', reject);
  });
}

describe('bedrock-managed-agents-bridge-lite (MIT)', () => {
  it('bridges agent.custom_tool_use -> Edge Web Intel API -> user.custom_tool_result with 503 storage_not_ready retry', async () => {
    const edgeCalls: Array<{ url: string; headers: http.IncomingHttpHeaders; body: unknown }> = [];
    const edgeBaseUrl = await startHttpServer((req, res) => {
      void readJson(req).then((body) => {
        edgeCalls.push({ url: req.url ?? '/', headers: req.headers, body });
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            ok: true,
            endpoint: req.url,
            markdown: '# Clean Markdown\nBedrock web_fetch gap solved.',
          }),
        );
      });
    });

    const receivedResults: Array<{ custom_tool_use_id: string; is_error?: boolean; text: string }> = [];
    let stream503Left = 1;
    let wakeStream: (() => void) | null = null;

    const bedrockBaseUrl = await startHttpServer((req, res) => {
      if (req.method === 'GET' && req.url?.includes('/events/stream')) {
        if (stream503Left > 0) {
          stream503Left--;
          res.writeHead(503, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              type: 'error',
              error: {
                type: 'api_error',
                message: 'Workspace storage not ready yet.',
                details: { error_code: 'storage_not_ready' },
              },
            }),
          );
          return;
        }

        res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' });
        res.write(
          `event: agent.custom_tool_use\ndata: ${JSON.stringify({
            id: 'sevt_web_1',
            type: 'agent.custom_tool_use',
            name: 'web_read_markdown',
            input: { url: 'https://blog.cloudflare.com/search-for-agents/' },
            processed_at: new Date().toISOString(),
          })}\n\n`,
        );
        res.write(
          `event: agent.custom_tool_use\ndata: ${JSON.stringify({
            id: 'sevt_web_2',
            type: 'agent.custom_tool_use',
            name: 'web_agent_search',
            input: { url: 'https://blog.cloudflare.com/search-for-agents/', query: 'markdown tokens' },
            processed_at: new Date().toISOString(),
          })}\n\n`,
        );
        res.write(
          `event: session.status_idle\ndata: ${JSON.stringify({
            id: 'sevt_idle_req',
            type: 'session.status_idle',
            processed_at: new Date().toISOString(),
            stop_details: null,
            stop_reason: { type: 'requires_action', event_ids: ['sevt_web_1', 'sevt_web_2'] },
          })}\n\n`,
        );

        wakeStream = () => {
          if (receivedResults.length < 2) return;
          res.write(
            `event: agent.message\ndata: ${JSON.stringify({
              id: 'sevt_msg_1',
              type: 'agent.message',
              processed_at: new Date().toISOString(),
              content: [{ type: 'text', text: 'Both web tools returned clean Markdown.' }],
            })}\n\n`,
          );
          res.write(
            `event: session.status_idle\ndata: ${JSON.stringify({
              id: 'sevt_idle_done',
              type: 'session.status_idle',
              processed_at: new Date().toISOString(),
              stop_details: null,
              stop_reason: { type: 'end_turn' },
            })}\n\n`,
          );
          res.end();
        };
        return;
      }

      if (req.method === 'POST' && req.url?.endsWith('/events')) {
        void readJson(req).then((body) => {
          const events = ((body as { events?: Array<Record<string, unknown>> })?.events ?? []);
          for (const ev of events) {
            const blocks = (ev['content'] as Array<{ text?: string }>) ?? [];
            receivedResults.push({
              custom_tool_use_id: String(ev['custom_tool_use_id']),
              is_error: Boolean(ev['is_error']),
              text: blocks[0]?.text ?? '',
            });
          }
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ data: [] }));
          wakeStream?.();
        });
        return;
      }

      res.writeHead(404).end();
    });

    const edgeClient = new EdgeWebIntelLiteClient({
      apiMarketKey: 'apimarket-lite-key',
      baseUrl: edgeBaseUrl,
    });
    const tools = createEdgeWebTools(edgeClient);
    expect(toBedrockCustomTools(tools).map((t) => t.name)).toEqual([
      'web_read_markdown',
      'web_agent_search',
    ]);

    const retryErrors: unknown[] = [];
    const bedrock = new AnthropicBedrock({
      baseURL: bedrockBaseUrl,
      apiKey: 'test-key',
      maxRetries: 0,
    });

    const bridge = new BedrockSessionToolBridge({
      client: bedrock,
      tools,
      maxConcurrentCalls: 2,
      retryOptions: {
        baseDelayMs: 5,
        maxDelayMs: 20,
        onRetry: ({ error }) => retryErrors.push(error),
      },
    });

    const result = await bridge.run('sesn_lite_01');
    expect(result.stopReason).toBe('end_turn');
    expect(result.dispatched).toHaveLength(2);
    expect(result.agentMessages).toHaveLength(1);
    expect(retryErrors).toHaveLength(1);
    expect(retryErrors[0]).toBeInstanceOf(StorageNotReadyError);

    expect(edgeCalls).toHaveLength(2);
    expect(edgeCalls.map((c) => c.url).sort()).toEqual(['/v1/agent-search', '/v1/markdown']);
    expect(edgeCalls[0]?.headers['x-magicapi-key']).toBe('apimarket-lite-key');

    expect(receivedResults).toHaveLength(2);
    for (const r of receivedResults) {
      expect(r.is_error).toBe(false);
      expect(r.text.length).toBeLessThanOrEqual(MAX_TOOL_OUTPUT_CHARS);
      expect(r.text).toContain('Bedrock web_fetch gap solved.');
    }
  });

  it('supports RapidAPI headers and enforces SSRF Shield, fail-closed keys, and maxConcurrentCalls validation', async () => {
    const captured: Array<http.IncomingHttpHeaders> = [];
    const edgeBaseUrl = await startHttpServer((req, res) => {
      captured.push(req.headers);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
    });

    const rapidClient = new EdgeWebIntelLiteClient({
      rapidApiKey: 'rapid-lite-key',
      rapidApiHost: 'edge-web-intel-api.p.rapidapi.com',
      baseUrl: edgeBaseUrl,
    });
    const [webRead] = createEdgeWebTools(rapidClient);
    await webRead.execute({ url: 'https://example.com/' }, {
      toolUseId: 'tu_rapid',
      signal: new AbortController().signal,
    });

    expect(captured[0]?.['x-rapidapi-key']).toBe('rapid-lite-key');
    expect(captured[0]?.['x-rapidapi-host']).toBe('edge-web-intel-api.p.rapidapi.com');

    // SSRF shield blocks AWS IMDS, loopback, RFC1918, IPv6 SIIT/NAT64/Teredo/6to4, numeric IPs & file://
    for (const unsafe of [
      'http://169.254.169.254/latest/meta-data/',
      'http://127.0.0.1/',
      'http://10.0.0.5/',
      'http://[::1]/',
      'http://[0:0:0:0:0:0:0:1]/',
      'http://[::ffff:0:169.254.169.254]/',
      'http://[64:ff9b:1::a9fe:a9fe]/',
      'http://[64:ff9b::169.254.169.254]/',
      'http://[2001:0::1]/',
      'http://[2002:a9fe:a9fe::]/',
      'http://0177.0.0.1/',
      'http://127.1/',
      'file:///etc/passwd',
    ]) {
      expect(() => assertSafePublicUrl(unsafe)).toThrow(SsrfBlockedError);
    }

    // Reentrancy-safe AsyncSemaphore never deadlocks on nested run() and respects limit across parallel calls
    const sem1 = new AsyncSemaphore(1);
    const nested = await sem1.run(async () => sem1.run(async () => 'reentrant-ok'), AbortSignal.timeout(1_000));
    expect(nested).toBe('reentrant-ok');

    const sem2 = new AsyncSemaphore(2);
    let inFlight = 0;
    let peak = 0;
    await Promise.all(
      [1, 2, 3, 4].map(() =>
        sem2.run(async () => {
          inFlight++;
          peak = Math.max(peak, inFlight);
          await new Promise((r) => setTimeout(r, 25));
          inFlight--;
        }),
      ),
    );
    expect(peak).toBe(2);

    // Fail-closed env check
    expect(() => EdgeWebIntelLiteClient.fromEnv({})).toThrow(ConfigurationError);

    // maxConcurrentCalls validation
    const bedrock = new AnthropicBedrock({ baseURL: 'http://127.0.0.1:1', apiKey: 'test-key' });
    expect(() => new BedrockSessionToolBridge({ client: bedrock, tools: [], maxConcurrentCalls: 0 })).toThrow(
      RangeError,
    );
    expect(() => new BedrockSessionToolBridge({ client: bedrock, tools: [], maxConcurrentCalls: 1.5 })).toThrow(
      RangeError,
    );
  });
});

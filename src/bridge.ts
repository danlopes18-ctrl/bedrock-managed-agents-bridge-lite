import type AnthropicBedrock from '@anthropic-ai/bedrock-sdk';
import type {
  BetaManagedAgentsAgentCustomToolUseEvent,
  BetaManagedAgentsAgentMessageEvent,
  BetaManagedAgentsUserCustomToolResultEventParams,
} from '@anthropic-ai/sdk/resources/beta/sessions/events';
import {
  AsyncSemaphore,
  MAX_TOOL_OUTPUT_CHARS,
  createToolTimeoutSignal,
  truncateToolOutput,
  validateMaxConcurrentCalls,
  withStorageNotReadyRetry,
  type StorageNotReadyRetryOptions,
} from './guardrails.js';
import type { LiteBridgeTool } from './edge-tools.js';

export interface BedrockSessionToolBridgeOptions {
  /** Configured `@anthropic-ai/bedrock-sdk@1.2.0` client. */
  client: AnthropicBedrock;
  /** Custom tools exposed to the Bedrock Managed Agent. */
  tools: ReadonlyArray<LiteBridgeTool<any>>;
  /** Max concurrent tool calls across session threads (integer >= 1 or null, default 1). */
  maxConcurrentCalls?: number | null;
  /** Retry policy for HTTP 503 `StorageNotReadyError`. */
  retryOptions?: Omit<StorageNotReadyRetryOptions, 'signal'>;
  /** Per-tool execution timeout ms (default 30_000, strictly < 300_000). */
  toolTimeoutMs?: number;
  /** Max characters returned per tool result (default 30,000 matching sdk-v1.16.0). */
  maxOutputChars?: number;
}

export interface BedrockDispatchedTool {
  readonly toolUseId: string;
  readonly name: string;
  readonly isError: boolean;
  readonly posted: boolean;
}

export interface BedrockBridgeRunResult {
  readonly sessionId: string;
  readonly dispatched: ReadonlyArray<BedrockDispatchedTool>;
  readonly agentMessages: ReadonlyArray<BetaManagedAgentsAgentMessageEvent>;
  readonly stopReason: string | null;
  readonly peakConcurrency: number;
  readonly aborted: boolean;
}

/**
 * Minimal MIT tool bridge for `@anthropic-ai/bedrock-sdk@1.2.0`.
 * Streams `client.beta.sessions.events.stream()`, executes `agent.custom_tool_use`
 * events with `maxConcurrentCalls` + `503 storage_not_ready` retry + 30k truncation,
 * and sends `user.custom_tool_result` via `client.beta.sessions.events.send()`.
 */
export class BedrockSessionToolBridge {
  readonly client: AnthropicBedrock;
  readonly maxConcurrentCalls: number | null;
  private readonly semaphore: AsyncSemaphore;
  private readonly toolsByName: Map<string, LiteBridgeTool<any>>;
  private readonly retryOptions: Omit<StorageNotReadyRetryOptions, 'signal'>;
  private readonly toolTimeoutMs: number;
  private readonly maxOutputChars: number;

  constructor(options: BedrockSessionToolBridgeOptions) {
    this.client = options.client;
    this.maxConcurrentCalls = validateMaxConcurrentCalls(options.maxConcurrentCalls);
    this.semaphore = new AsyncSemaphore(this.maxConcurrentCalls);
    this.retryOptions = options.retryOptions ?? {};
    this.toolTimeoutMs = options.toolTimeoutMs ?? 30_000;
    this.maxOutputChars = options.maxOutputChars ?? MAX_TOOL_OUTPUT_CHARS;

    this.toolsByName = new Map();
    for (const tool of options.tools) {
      this.toolsByName.set(tool.name, tool);
    }
  }

  async run(sessionId: string, opts: { signal?: AbortSignal } = {}): Promise<BedrockBridgeRunResult> {
    const localAbort = new AbortController();
    const signal = opts.signal ? AbortSignal.any([opts.signal, localAbort.signal]) : localAbort.signal;

    const dispatched: BedrockDispatchedTool[] = [];
    const agentMessages: BetaManagedAgentsAgentMessageEvent[] = [];
    const seenIds = new Set<string>();
    const inFlight = new Set<Promise<void>>();
    let stopReason: string | null = null;
    let streamController: AbortController | null = null;

    const onExternalAbort = () => streamController?.abort();
    opts.signal?.addEventListener('abort', onExternalAbort, { once: true });

    try {
      const stream = await withStorageNotReadyRetry(
        () => this.client.beta.sessions.events.stream(sessionId, undefined, { signal }),
        { ...this.retryOptions, signal },
      );
      streamController = stream.controller;

      for await (const event of stream) {
        if (signal.aborted) break;

        if (event.type === 'agent.message') {
          agentMessages.push(event);
          continue;
        }

        if (event.type === 'agent.custom_tool_use') {
          if (seenIds.has(event.id)) continue;
          seenIds.add(event.id);
          const task = this.dispatchOne(sessionId, event, signal).then((d) => {
            dispatched.push(d);
          });
          inFlight.add(task);
          void task.finally(() => inFlight.delete(task));
          continue;
        }

        if (event.type === 'session.status_terminated' || event.type === 'session.deleted') {
          stopReason = event.type;
          break;
        }

        if (event.type === 'session.status_idle') {
          const reason = event.stop_reason?.type ?? 'idle';
          if (reason === 'requires_action') continue;
          stopReason = reason;
          break;
        }
      }

      if (inFlight.size > 0) await Promise.allSettled(Array.from(inFlight));

      return {
        sessionId,
        dispatched,
        agentMessages,
        stopReason: signal.aborted ? 'aborted' : stopReason,
        peakConcurrency: this.semaphore.maxObservedConcurrency,
        aborted: signal.aborted,
      };
    } catch (err) {
      if (opts.signal?.aborted) {
        if (inFlight.size > 0) await Promise.allSettled(Array.from(inFlight));
        return {
          sessionId,
          dispatched,
          agentMessages,
          stopReason: 'aborted',
          peakConcurrency: this.semaphore.maxObservedConcurrency,
          aborted: true,
        };
      }
      throw err;
    } finally {
      opts.signal?.removeEventListener('abort', onExternalAbort);
      if (!localAbort.signal.aborted) localAbort.abort();
    }
  }

  private async dispatchOne(
    sessionId: string,
    event: BetaManagedAgentsAgentCustomToolUseEvent,
    sessionSignal: AbortSignal,
  ): Promise<BedrockDispatchedTool> {
    const tool = this.toolsByName.get(event.name);
    let text: string;
    let isError = false;

    if (!tool) {
      isError = true;
      text = `Error: Unknown custom tool "${event.name}".`;
    } else {
      try {
        text = await this.semaphore.run(async () => {
          const parsed = tool.parse(event.input);
          const execSignal = createToolTimeoutSignal(this.toolTimeoutMs, sessionSignal);
          return tool.execute(parsed, { toolUseId: event.id, signal: execSignal });
        }, sessionSignal);
      } catch (err) {
        if (sessionSignal.aborted) {
          return { toolUseId: event.id, name: event.name, isError: true, posted: false };
        }
        isError = true;
        text = `Tool execution failed: ${err instanceof Error ? `${err.name}: ${err.message}` : String(err)}`;
      }
    }

    const resultEvent: BetaManagedAgentsUserCustomToolResultEventParams = {
      type: 'user.custom_tool_result',
      custom_tool_use_id: event.id,
      is_error: isError,
      content: [{ type: 'text', text: truncateToolOutput(text, this.maxOutputChars) }],
    };

    if (sessionSignal.aborted) {
      return { toolUseId: event.id, name: event.name, isError, posted: false };
    }

    await withStorageNotReadyRetry(
      () => this.client.beta.sessions.events.send(sessionId, { events: [resultEvent] }, { signal: sessionSignal }),
      { ...this.retryOptions, signal: sessionSignal },
    );

    return { toolUseId: event.id, name: event.name, isError, posted: true };
  }
}

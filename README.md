# bedrock-managed-agents-bridge-lite (MIT)

**Fix Amazon Bedrock Claude Managed Agents' two Day-0 gaps in 2 minutes (TypeScript · Node 22+ · Zero Bloat).**

> 📖 **[Read the Full TypeScript Architecture Guide →](https://danlopes18-ctrl.github.io/guides/bedrock-claude-managed-agents-typescript-bridge-guide.html)** · 🚀 **[Upgrade to the Full 15-Tool + AWS Enterprise PRO Kit ($49 on Gumroad) →](https://danlopes3.gumroad.com/l/bedrock-managed-agents-kit)**

If you installed `@anthropic-ai/bedrock-sdk@1.2.0` after AWS re:Invent 2026, you probably hit both walls immediately:

1. **Bedrock blocks `web_fetch` and `web_search` with HTTP 400** — per `BetaManagedAgentsBedrockAgentToolParams`, naming either tool in `agent_toolset_20260401` fails with HTTP 400 (even with `enabled: false`), leaving Bedrock agents blind to the web.
2. **`BedrockEvents` does not include `.toolRunner()` yet** — unlike first-party `@anthropic-ai/sdk@1.16.0`, Bedrock's `client.beta.sessions.events` only exposes `list()`, `send()`, and `stream()`.

`bedrock-managed-agents-bridge-lite` gives you a clean, strictly typed **MIT-licensed** `BedrockSessionToolBridge` plus 2 SSRF-shielded web tools (`web_read_markdown` & `web_agent_search`) that solve both gaps immediately.

---

## Features Included (MIT)

- **`BedrockSessionToolBridge`**: Streams `client.beta.sessions.events.stream()`, dispatches `agent.custom_tool_use`, and posts `user.custom_tool_result` via `events.send()`.
- **`maxConcurrentCalls` Semaphore**: Validated identically to `@anthropic-ai/sdk@1.16.0` (integer `>= 1` or `null`, default `1`, throws `RangeError` on invalid input).
- **`503 storage_not_ready` Resilience**: Exponential backoff + jitter retrying real `StorageNotReadyError` instances (`AbortSignal`-aware).
- **2 Ready-to-Use Web Tools** (solving Bedrock's HTTP 400 `web_fetch`/`web_search` gap):
  - `web_read_markdown` (`POST /v1/markdown`) — clean LLM-ready Markdown + token count
  - `web_agent_search` (`POST /v1/agent-search`) — 4-Tier Cascade Discovery (`/.well-known/search` -> `Accept: text/markdown` -> `/llms.txt` -> BM25)
  - Supports **API.market** (`x-magicapi-key`, Free tier included) and **RapidAPI** (`x-rapidapi-key` + `x-rapidapi-host`).
- **Fail-Closed Guardrails**: Pre-flight **SSRF Shield** (blocks `169.254.169.254`, `127.0.0.1`, RFC1918, `[::1]`, IPv6 SIIT `::ffff:0:0:0/96`, NAT64 `64:ff9b:1::/48`, Teredo `2001::/32`, `file://`), strict `<= 30,000`-char output truncation, `< 300s` `AbortSignal.any` timeouts, and zero hardcoded secrets.

---

## 2-Minute Quickstart

```bash
npm install
npm run typecheck   # Strict tsc --noEmit (0 errors, 0 @ts-ignore)
npm test            # Deterministic local HTTP/SSE wire-contract test ($0.00 AWS cost)
```

### Wire It to Amazon Bedrock

```ts
import AnthropicBedrock from '@anthropic-ai/bedrock-sdk';
import {
  BedrockSessionToolBridge,
  EdgeWebIntelLiteClient,
  createEdgeWebTools,
  toBedrockCustomTools,
} from './src/index.js';

const edgeClient = EdgeWebIntelLiteClient.fromEnv(process.env);
const tools = createEdgeWebTools(edgeClient);

const bedrock = new AnthropicBedrock({ awsRegion: process.env.AWS_REGION });

// 1. Register your agent with `web_read_markdown` & `web_agent_search`
//    (Never include `web_fetch` or `web_search` in agent_toolset_20260401 on Bedrock!)
const agent = await bedrock.beta.agents.create({
  name: 'bedrock-web-researcher',
  model: 'us.anthropic.claude-sonnet-4-6-v1:0',
  execution_identity: {
    type: 'aws_role',
    role_arn: process.env.BEDROCK_EXECUTION_ROLE_ARN!,
  },
  tools: [
    { type: 'agent_toolset_20260401' },
    ...toBedrockCustomTools(tools),
  ],
});

// 2. Drive the session event stream automatically
const bridge = new BedrockSessionToolBridge({
  client: bedrock,
  tools,
  maxConcurrentCalls: 2,
});

const result = await bridge.run(sessionId);
console.log(result.stopReason, result.dispatched);
```

---

## Honest Testing Transparency (Mock vs. Live AWS)

- **Local Wire-Contract Tests (`npm test`):** Run **100% locally at US$ 0.00** against a local HTTP/SSE mock server using the real `AnthropicBedrock({ baseURL, apiKey })` client. They verify `agent.custom_tool_use` -> `user.custom_tool_result`, real `StorageNotReadyError` (`503 storage_not_ready`) retries, `maxConcurrentCalls`, SSRF blocking, and API.market/RapidAPI headers.
- **Live AWS Bedrock:** Running live sessions requires your own AWS account with Bedrock Claude model access, an IAM `execution_identity` role, and an AgentCore Runtime V2 ARN.

---

## Upgrade to Production? Compare MIT Lite vs. PRO Kit ($49)

| Capability | MIT Lite (This Repo) | **PRO Production Kit ($49)** |
| :--- | :---: | :---: |
| `BedrockSessionToolBridge` (`bedrock-sdk@1.2.0`) | ✅ | ✅ + `streamDispatches()` generator + `createBedrockSessionSafe()` |
| First-Party `@anthropic-ai/sdk@1.16.0` (`SessionToolRunner` + `EnvironmentWorker`) | — | ✅ Dual-Mode Wrapper |
| Two-Level Concurrency (Session + Edge API / Apify Semaphores) | Session only | ✅ Session + Provider Level |
| Edge Web Intel API v1.1.2 Tools (API.market + RapidAPI) | 2 tools | ✅ **All 7 tools** (Readiness, Audit, GitHub, RSS, B2B Contacts) |
| Apify Store Pay-per-Event Batch Actors (`run-sync-get-dataset-items`) | — | ✅ **All 8 Actors** (SaaS Pricing, ATS Hiring Signals, Sitemaps, B2B) |
| DNS-Verified SSRF Shield + `maxPaidToolCallsPerSession` Budget Cap | Pre-flight SSRF | ✅ Pre-flight + DNS Rebinding + Budget Cap |
| AWS Enterprise Pack (IAM JSON, S3/Memory/Coordinator Templates, AgentCore OpenAPI 3.1, 60s Smoke Script) | — | ✅ Included |

---

## Production Ecosystem & Resources

- 🚀 **[Get the Full PRO Production Kit ($49 on Gumroad)](https://danlopes3.gumroad.com/l/bedrock-managed-agents-kit)** — Dual-mode bridge (`AsyncLocalStorage` reentrancy-safe semaphores), all 15 web/B2B tools, DNS-verified IPv6 SSRF Shield, paid-call budget caps, and AWS Enterprise IAM ABAC/AgentCore Pack.
- 📖 **[Technical Engineering Guide — Fixing Amazon Bedrock Claude Managed Agents' Web & ToolRunner Gaps in TypeScript](https://danlopes18-ctrl.github.io/guides/bedrock-claude-managed-agents-typescript-bridge-guide.html)** — Deep-dive walkthrough of `@anthropic-ai/bedrock-sdk@1.2.0`, HTTP 400 `web_fetch`/`web_search`, `AsyncLocalStorage` semaphores, `503 StorageNotReadyError` backoff, SSRF IPv6 SIIT/NAT64, IAM ABAC least-privilege, and `$0.00` local SSE contract testing.
- 🌐 **[Edge Web Intel API v1.1.2 (API.market Free Tier + $19/$49/$149/mo)](https://api.market/store/danlopes18/edge-web-intel-api)** — Sub-second zero-browser REST API powering `web_read_markdown` and `web_agent_search` (also supports RapidAPI headers).
- 🤖 **[8 Zero-Browser Apify Store Actors (`apify.com/danlopes18`)](https://apify.com/danlopes18)** — Pay-per-Event SaaS pricing matrices (`$7/1k`), ATS hiring signals (`$6/1k`), agent-readiness fleet audits (`$5/1k`), and B2B enrichment.
- 🛠️ **Need Turnkey AWS Deployment in 3–5 Days?** Fixed-price **Upwork Project Catalog Gig ($295 / $545 / $950)** for Claude Managed Agents on Amazon Bedrock, IAM least-privilege, S3/Memory Stores, and AgentCore Gateway MCP — see [danlopes18-ctrl.github.io](https://danlopes18-ctrl.github.io/).

## License

MIT — Copyright (c) 2026 Daniel Lopes · AI DevTools.

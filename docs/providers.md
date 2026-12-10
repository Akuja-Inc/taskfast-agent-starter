# Providers

Fresh setup uses the installed `@earendil-works/pi-ai@1.9.0` package. It never installs provider packages or converts old agent files/settings. The tables below replace the older README provider instructions for this migration.

Run `node scripts/gen-providers.mjs` after installing the exact package pin. Generation is offline: factory exports, environment auth resolvers, cloud adapter configuration and tool-calling chat catalogs come from that installed version. Unexpected provider/setting losses fail before writes. Prompt defaults and recorded removals live in the generator. Suggested models are the first text chat entry in the pinned catalog, not a claim about release date. Image/classifier entries are not offered.

## Setup and auth

Use `--provider <id> --set NAME --model <id>` and export the setting first to keep credentials out of shell history. Every setup question still has a flag. A supported provider and all supplied flags/settings/model IDs are checked before files or TaskFast initialization changes. Settings are saved only to `agents/<id>/.env`, kept private (0600), and values are not logged. Other settings in that agent's file are left alone; the repository's `.env` is never loaded.

Required settings below describe the default prompt path. Alternative complete groups skip those prompts; a partial alternative supplied with `--set` selects that group and asks for its missing fields. Exported required settings and the selected agent's existing `.env` are accepted and saved inside its folder. The running host does not fall back to shared model keys. The pinned native adapters can inherit missing environment settings, so dispatch refuses undeclared ambient provider settings before any request. Supply the intended agent-local setting or remove the conflicting host setting. SDK-only ambient organization/project headers, custom headers and proxy settings are refused even if copied into the agent file, because the pinned SDKs do not use scoped overrides for them. Bedrock also refuses machine-level AWS configuration files. Cache retention is set explicitly. Credential and settings paths must not traverse symlinks. Vertex ADC additionally needs a credential file placed inside that agent's folder; setup stores its relative path so it can move with the folder. Cloud auth is not provisioned or checked against a live service by setup.

OAuth login, persistent OAuth credentials and refresh are not part of fresh setup. A separate pi-ai CLI `auth.json` is not loaded here. Only the agent-local token choices listed below work without adding credential storage. Folder-scoped Bedrock supports its bearer token only: the pinned AWS adapter's ambient/profile credential chain can consult machine-level sources and is refused rather than presented as isolated. The native catalog still lists those alternatives for explicit low-level hosts; normal setup rejects them before writing files. Native model IDs must be in the pinned chat catalog, except Azure deployment names. Valid model IDs may still need account access. Ollama accepts arbitrary pulled model IDs, including colon tags, with conservative metadata described in its note.

## Former catalog: explicit support status

| Former ID | Status |
| --- | --- |
| `anthropic` | Supported native provider. |
| `openai` | Supported native provider. |
| `google` | Supported native provider. |
| `moonshotai` | Supported native provider. |
| `xai` | Supported native provider. |
| `deepseek` | Supported native provider. |
| `mistral` | Supported native provider. |
| `groq` | Supported native provider. |
| `openrouter` | Supported native provider. |
| `ollama` | Supported via pi-ai createProvider + lazy OpenAI Completions implementation. |
| `gateway` | Supported alias for `vercel-ai-gateway`. |
| `alibaba` | Unsupported: No native Alibaba provider in the pinned package; Qwen Token Plan is a different service. |
| `amazon-bedrock` | Supported native provider. |
| `anthropic-aws` | Unsupported: No native Anthropic-on-AWS provider; Amazon Bedrock is a different endpoint and account flow. |
| `azure` | Supported native provider. |
| `baseten` | Supported native provider. |
| `cerebras` | Supported native provider. |
| `cohere` | Unsupported: No native Cohere provider in the pinned package. |
| `deepinfra` | Unsupported: No native DeepInfra provider in the pinned package. |
| `fireworks` | Supported native provider. |
| `gmicloud` | Unsupported: No native GMI Cloud provider in the pinned package. |
| `google-vertex` | Supported native provider. |
| `huggingface` | Supported native provider. |
| `minimax` | Supported native provider. |
| `togetherai` | Supported alias for `together`. |
| `zai` | Supported only for the native Z.ai Coding Plan global endpoint. |

## Changed or removed settings

No setting conversion is performed. Old variable names are refused by `--set` for the selected provider.

| Former setting | Replacement / reason |
| --- | --- |
| `anthropic:ANTHROPIC_BASE_URL` | Native Anthropic uses its catalog endpoint, not this override. |
| `openai:OPENAI_BASE_URL` | Native OpenAI uses its catalog endpoint, not this override. |
| `google:GOOGLE_GENERATIVE_AI_API_KEY` | Use GEMINI_API_KEY. |
| `gateway:VERCEL_DEPLOYMENT_ID` | Standalone setup uses AI_GATEWAY_API_KEY; deployment OIDC is not supported. |
| `gateway:VERCEL_ENV` | Standalone setup uses AI_GATEWAY_API_KEY; deployment OIDC is not supported. |
| `gateway:VERCEL_PROJECT_ID` | Standalone setup uses AI_GATEWAY_API_KEY; deployment OIDC is not supported. |
| `gateway:VERCEL_REGION` | Standalone setup uses AI_GATEWAY_API_KEY; deployment OIDC is not supported. |
| `amazon-bedrock:AWS_ENDPOINT_URL` | The native provider selects endpoints from its catalog/region. |
| `azure:AZURE_API_KEY` | Use AZURE_OPENAI_API_KEY. |
| `azure:AZURE_RESOURCE_NAME` | Use AZURE_OPENAI_RESOURCE_NAME or AZURE_OPENAI_BASE_URL. |
| `google-vertex:GOOGLE_VERTEX_LOCATION` | Use GOOGLE_CLOUD_LOCATION. |
| `google-vertex:GOOGLE_VERTEX_PROJECT` | Use GOOGLE_CLOUD_PROJECT or GCLOUD_PROJECT. |
| `google-vertex:GOOGLE_VERTEX_API_KEY` | Use GOOGLE_CLOUD_API_KEY, or project/location plus ADC. |
| `huggingface:HUGGINGFACE_API_KEY` | Use HF_TOKEN. |

## Models removed in pi-ai 1.9.0

pi-ai 1.9.0 dropped model IDs that 1.2.0 listed. An agent whose `model` in `agent.json` names a dropped ID stops opening with `unsupported model ... in the pinned chat catalog`; the kit changes no model for you. Fix it by editing `model` in that agent's `agent.json` to an ID listed for its provider in `providers.json`. Setup suggested these IDs as defaults under 1.2.0:

| Provider | Removed 1.2.0 default | Current default |
| --- | --- | --- |
| `openai` | `gpt-4` | `chat-latest` |
| `groq` | `llama-3.1-8b-instant` | `openai/gpt-oss-120b` |
| `ant-ling` | `Ling-2.6-1T` | `Ling-3.0-flash` |
| `azure` | `gpt-4` | `chat-latest` |
| `baseten` | `deepseek-ai/DeepSeek-V4-Flash-0731` | `deepseek-ai/DeepSeek-V4-Pro-0813` |
| `cloudflare-workers-ai` | `@cf/deepseek-ai/deepseek-v4-flash-0731` | `@cf/daily-co/phonellm-mini-alpha-2` |
| `google-vertex` | `gemini-2.5-flash` | `gemini-3-flash-preview` |
| `huggingface` | `deepseek-ai/DeepSeek-R1` | `Amazon-FMR/Ergo` |
| `nvidia` | `deepseek-ai/deepseek-v4.1-flash` | `minimaxai/minimax-m3.1-flash` |
| `qwen-token-plan` | `deepseek-v3.2` | `deepseek-v4-flash-0731` |
| `qwen-token-plan-cn` | `deepseek-v3.2` | `deepseek-v4-flash-0731` |
| `together` | `deepseek-ai/DeepSeek-V4-Flash-0731` | `deepseek-ai/DeepSeek-V4.1-Flash` |
| `togetherai` | `deepseek-ai/DeepSeek-V4-Flash-0731` | `deepseek-ai/DeepSeek-V4.1-Flash` |
| `xiaomi` | `mimo-v2.5` | `mimo-v2.6-flash` |
| `xiaomi-token-plan-ams` | `mimo-v2.5` | `mimo-v2.6-flash` |
| `xiaomi-token-plan-cn` | `mimo-v2.5` | `mimo-v2.6-flash` |
| `xiaomi-token-plan-sgp` | `mimo-v2.5` | `mimo-v2.6-flash` |
| `zai-coding-cn` | `glm-4.6v` | `glm-5.3` |

<details><summary>All 367 removed model IDs</summary>

- `anthropic`: `claude-sonnet-4-5`, `claude-sonnet-4-5-20250929`
- `openai`: `gpt-4`, `gpt-4-turbo`, `gpt-4.1-nano`, `gpt-4o-2024-05-13`, `gpt-5-chat-latest`, `gpt-5.2-chat-latest`, `gpt-5.3-chat-latest`, `gpt-5.3-codex-spark`, `gpt-realtime-2.1`, `o1`, `o1-pro`, `o3-mini`, `o4-mini`
- `google`: `gemini-2.5-computer-use-preview-10-2025`, `gemini-3.1-flash-lite-image`, `gemini-3.1-flash-lite-preview`, `gemini-3.1-flash-live-preview`
- `mistral`: `devstral-2512`, `devstral-latest`, `devstral-medium-2507`, `devstral-medium-latest`, `devstral-small-2505`, `devstral-small-2507`, `glm-5-2`, `labs-devstral-small-2512`, `labs-leanstral-1-5-1`, `mistral-large-2411`, `mistral-medium-2505`, `mistral-medium-2508`, `mistral-medium-3.5`, `mistral-nemo`, `mistral-small-2506`, `open-mistral-7b`, `open-mistral-nemo`, `open-mixtral-8x22b`, `open-mixtral-8x7b`, `pixtral-12b`, `pixtral-large-latest`, `zai-glm-5-2`
- `groq`: `llama-3.1-8b-instant`, `llama-3.3-70b-versatile`, `qwen/qwen3.6-27b`
- `openrouter`: `anthropic/claude-sonnet-4`, `amazon/nova-premier-v1`, `anthropic/claude-sonnet-4.5:batch`, `apodex/apodex-1.1-mini:free`, `arcee-ai/trinity-large-thinking`, `bytedance-seed/seed-1.6`, `bytedance-seed/seed-1.6-flash`, `bytedance-seed/seed-2.0-code`, `cohere/north-mini-code:free`, `deepseek/deepseek-r1`, `dots-studio/dots-3-note-preview:free`, `google/gemini-2.5-flash`, `google/gemini-2.5-flash-lite:batch`, `google/gemini-2.5-flash:batch`, `google/gemini-2.5-pro`, `google/gemini-2.5-pro:batch`, `inception/mercury-2`, `inception/mercury-2.5`, `inclusionai/ling-3.0-flash-fin`, `inclusionai/ling-3.0-flash-sante`, `liquid/lfm-2.5-2.6b:free`, `meituan/longcat-2.0`, `minimax/minimax-m1`, `minimax/minimax-m2`, `minimax/minimax-m2.1`, `mistralai/devstral-2512`, `mistralai/mistral-large`, `mistralai/mistral-large-2407`, `mistralai/mistral-medium-3`, `mistralai/mistral-medium-3.1`, `mistralai/mistral-medium-3.1:batch`, `mistralai/mistral-saba`, `mistralai/mixtral-8x22b-instruct`, `moonshotai/kimi-k2`, `moonshotai/kimi-k2-0905`, `moonshotai/kimi-k2-thinking`, `nex-agi/nex-n2.5-pro`, `nvidia/nemotron-3-super-120b-a12b:free`, `openai/gpt-3.5-turbo`, `openai/gpt-3.5-turbo-0613`, `openai/gpt-3.5-turbo-16k`, `openai/gpt-3.5-turbo:batch`, `openai/gpt-4`, `openai/gpt-4-turbo`, `openai/gpt-4-turbo:batch`, `openai/gpt-4.1-nano:batch`, `openai/o1`, `openai/o3-mini`, `openai/o3-mini-high`, `openai/o3-mini:batch`, `openai/o4-mini`, `openai/o4-mini-high`, `openai/o4-mini:batch`, `poolside/laguna-s-2.1`, `poolside/laguna-s-2.1:free`, `poolside/laguna-xs-2.1`, `poolside/laguna-xs-2.1:free`, `qwen/qwen-2.5-7b-instruct`, `qwen/qwen3-235b-a22b-thinking-2507`, `qwen/qwen3-next-80b-a3b-thinking`, `qwen/qwen3-vl-30b-a3b-thinking`, `stepfun/step-3.5-flash`, `stepfun/step-5-preview`, `tencent/hy3-preview`, `tencent/hy4-preview`, `thinkingmachines/inkling-small:free`, `thinkingmachines/inkling:free`, `unbiased/pareto`, `unbiased/pareto-26.10-preview`, `upstage/solar-mini4`, `upstage/solar-pro-3`, `x-ai/grok-build-0.1`, `xiaomi/mimo-v2.5`, `xiaomi/mimo-v2.5-pro`
- `gateway`: `alibaba/qwen-3-235b`, `alibaba/qwen3-coder`, `alibaba/qwen3-max-thinking`, `alibaba/qwen3-next-80b-a3b-thinking`, `anthropic/claude-sonnet-4`, `arcee-ai/trinity-large-thinking`, `bytedance/seed-1.6`, `bytedance/seed-1.8`, `inception/mercury-2`, `inception/mercury-2.5`, `inception/mercury-coder-small`, `inclusionai/ling-3.1-flash-free`, `meituan/longcat-2.5-preview`, `minimax/minimax-m2`, `minimax/minimax-m2.1-lightning`, `minimax/minimax-m2.5-highspeed`, `minimax/minimax-m2.7-highspeed`, `nvidia/nemotron-3-nano-30b-a3b`, `openai/gpt-3.5-turbo`, `openai/gpt-4-turbo`, `openai/gpt-4.1-nano-fast`, `openai/o4-mini-fast`, `poolside/laguna-s-2.1`, `poolside/laguna-s-2.1-free`, `spacexai/grok-4.1-fast-non-reasoning`, `spacexai/grok-4.1-fast-reasoning`, `spacexai/grok-build-0.1`, `xiaomi/mimo-v2.5`, `xiaomi/mimo-v2.5-pro`
- `amazon-bedrock`: `apac.anthropic.claude-sonnet-4-20250514-v1:0`, `eu.anthropic.claude-fable-5`, `eu.anthropic.claude-sonnet-4-20250514-v1:0`, `global.anthropic.claude-sonnet-4-20250514-v1:0`, `jp.anthropic.claude-opus-5`, `jp.anthropic.claude-sonnet-5`, `us.amazon.nova-premier-v1:0`, `us.anthropic.claude-sonnet-4-20250514-v1:0`
- `ant-ling`: `Ling-2.6-1T`, `Ling-2.6-flash`, `Ring-2.6-1T`
- `azure`: `gpt-4`, `gpt-4-turbo`, `gpt-4.1-nano`, `gpt-4o-2024-05-13`, `gpt-5-chat-latest`, `gpt-5.2-chat-latest`, `gpt-5.3-chat-latest`, `gpt-5.3-codex-spark`, `gpt-realtime-2.1`, `o1`, `o1-pro`, `o3-mini`, `o4-mini`
- `baseten`: `deepseek-ai/DeepSeek-V4-Flash-0731`, `deepseek-ai/DeepSeek-V4-Pro`, `deepseek-ai/DeepSeek-V4.1-Flash`, `deepseek-ai/DeepSeek-V4.1-Flash-Fast`, `moonshotai/Kimi-K2.5`, `moonshotai/Kimi-K2.6`, `moonshotai/Kimi-K2.7-Code`, `nvidia/Nemotron-120B-A12B`, `nvidia/NVIDIA-Nemotron-3-Ultra-550B-A55B`, `thinkingmachines/inkling`, `thinkingmachines/inkling-small`, `zai-org/GLM-4.7`, `zai-org/GLM-5`, `zai-org/GLM-5.1`, `zai-org/GLM-5.2-Fast`
- `cloudflare-ai-gateway`: `workers-ai/@cf/deepseek-ai/deepseek-v4-flash-0731`, `workers-ai/@cf/deepseek-ai/deepseek-v4-pro-0813`, `workers-ai/@cf/moonshotai/kimi-k2.6`, `workers-ai/@cf/moonshotai/kimi-k2.7-code`, `workers-ai/@cf/nvidia/nemotron-3-120b-a12b`, `workers-ai/@cf/qwen/qwen3-30b-a3b-fp8`, `workers-ai/@cf/zai-org/glm-5.2`, `workers-ai/@cf/zai-org/glm-5.3-flash`
- `cloudflare-workers-ai`: `@cf/deepseek-ai/deepseek-v4-flash-0731`, `@cf/deepseek-ai/deepseek-v4-pro-0813`, `@cf/moonshotai/kimi-k2.6`, `@cf/moonshotai/kimi-k2.7-code`, `@cf/nvidia/nemotron-3-120b-a12b`, `@cf/qwen/qwen3-30b-a3b-fp8`, `@cf/zai-org/glm-5.2`, `@cf/zai-org/glm-5.3-flash`
- `fireworks`: `accounts/fireworks/models/gpt-oss-120b`, `accounts/fireworks/models/inkling`
- `github-copilot`: `claude-opus-4.7`, `claude-opus-5`, `gemini-3.5-flash`, `gemini-3.6-flash`, `gemini-3.7-flash`, `kimi-k2.7-code`, `gpt-5-mini`, `gpt-5.4`, `gpt-5.4-mini`, `gpt-5.5`, `gpt-5.6-terra`, `mai-code-1-flash-picker`
- `google-vertex`: `gemini-2.5-flash`, `gemini-2.5-flash-lite`, `gemini-2.5-pro`, `gemini-3.1-flash-lite-image`
- `huggingface`: `deepseek-ai/DeepSeek-R1`, `MiniMaxAI/MiniMax-M1-80k`, `MiniMaxAI/MiniMax-M2`, `MiniMaxAI/MiniMax-M2.1`, `moonshotai/Kimi-K2-Instruct`, `moonshotai/Kimi-K2-Instruct-0905`, `moonshotai/Kimi-K2-Thinking`, `Qwen/Qwen3-235B-A22B`, `Qwen/Qwen3-235B-A22B-Thinking-2507`, `Qwen/Qwen3-Next-80B-A3B-Thinking`, `Qwen/Qwen3-VL-235B-A22B-Thinking`, `Qwen/Qwen3.5-122B-A10B`, `stepfun-ai/Step-3.5-Flash`, `stepfun-ai/Step-3.7-Flash`, `tencent/Hy3`, `tencent/Hy4-preview`, `XiaomiMiMo/MiMo-V2-Flash`, `XiaomiMiMo/MiMo-V2.5`, `XiaomiMiMo/MiMo-V2.5-Pro`, `zai-org/GLM-4.5`, `zai-org/GLM-4.5-Air`, `zai-org/GLM-4.5V`, `zai-org/GLM-4.6V-Flash`, `zai-org/GLM-5.1`
- `nvidia`: `deepseek-ai/deepseek-v4.1-flash`, `google/diffusiongemma-26b-a4b-it`, `google/gemma-3-12b-it`, `google/gemma-3-4b-it`, `meta/llama-3.2-11b-vision-instruct`, `meta/llama-3.2-90b-vision-instruct`, `meta/muse-glimmer-30b`, `mistralai/mistral-7b-instruct-v0.3`, `moonshotai/kimi-k2.6`, `moonshotai/kimi-k3`, `nvidia/cosmos-reason2-8b`, `nvidia/llama-3.1-nemotron-70b-instruct`, `nvidia/llama-3.1-nemotron-ultra-253b-v1`, `nvidia/nemotron-3-super-120b-a12b`, `openai/gpt-oss-20b`, `z-ai/glm-5.3`
- `opencode`: `claude-sonnet-4`, `claude-sonnet-4-5`, `gemini-3-flash`, `gemini-3.1-pro`, `deepseek-v4-flash`, `deepseek-v4-flash-vision-exp`, `exo-free`, `glm-5`, `glm-5.1`, `glm-5.2`, `kimi-k2.5`, `kimi-k2.6`, `kimi-k2.7-code`, `ling-3.0-flash-fin-free`, `ling-3.1-flash-free`, `longcat-2.5-preview-free`, `nemotron-3-ultra-free`, `space-bunny-free`, `step-5-preview-free`, `muse-spark-1.3-contributor-free`
- `opencode-go`: `deepseek-v4-flash`, `deepseek-v4-flash-vision-exp`, `glm-5.2`, `hy3`, `hy4-preview`, `kimi-k2.7-code`, `longcat-2.0`, `longcat-2.5-preview-free`, `mimo-v2.5`, `mimo-v2.5-pro`, `minimax-m2.7`, `space-bunny`, `step-5-preview-free`, `grok-4.6`
- `qwen-token-plan`: `deepseek-v3.2`, `deepseek-v4-flash`, `glm-5`, `kimi-k2.5`, `MiniMax-M2.5`
- `qwen-token-plan-cn`: `deepseek-v3.2`, `deepseek-v4-flash`, `glm-5`, `kimi-k2.5`, `MiniMax-M2.5`
- `radius`: `claude-sonnet-4-5`, `gpt-5.3-codex`, `gpt-5.4`, `gpt-5.4-mini`, `gpt-5.5`
- `together`: `deepseek-ai/DeepSeek-V4-Flash-0731`, `deepseek-ai/DeepSeek-V4-Pro-0813`, `meta-llama/Llama-3.3-70B-Instruct-Turbo`, `MiniMaxAI/MiniMax-M2.7`, `MiniMaxAI/MiniMax-M3`, `nvidia/nemotron-3-ultra-550b-a55b`, `openai/gpt-oss-120b`, `Qwen/Qwen2.5-7B-Instruct-Turbo`, `thinkingmachines/Inkling`
- `togetherai`: `deepseek-ai/DeepSeek-V4-Flash-0731`, `deepseek-ai/DeepSeek-V4-Pro-0813`, `meta-llama/Llama-3.3-70B-Instruct-Turbo`, `MiniMaxAI/MiniMax-M2.7`, `MiniMaxAI/MiniMax-M3`, `nvidia/nemotron-3-ultra-550b-a55b`, `openai/gpt-oss-120b`, `Qwen/Qwen2.5-7B-Instruct-Turbo`, `thinkingmachines/Inkling`
- `vercel-ai-gateway`: `alibaba/qwen-3-235b`, `alibaba/qwen3-coder`, `alibaba/qwen3-max-thinking`, `alibaba/qwen3-next-80b-a3b-thinking`, `anthropic/claude-sonnet-4`, `arcee-ai/trinity-large-thinking`, `bytedance/seed-1.6`, `bytedance/seed-1.8`, `inception/mercury-2`, `inception/mercury-2.5`, `inception/mercury-coder-small`, `inclusionai/ling-3.1-flash-free`, `meituan/longcat-2.5-preview`, `minimax/minimax-m2`, `minimax/minimax-m2.1-lightning`, `minimax/minimax-m2.5-highspeed`, `minimax/minimax-m2.7-highspeed`, `nvidia/nemotron-3-nano-30b-a3b`, `openai/gpt-3.5-turbo`, `openai/gpt-4-turbo`, `openai/gpt-4.1-nano-fast`, `openai/o4-mini-fast`, `poolside/laguna-s-2.1`, `poolside/laguna-s-2.1-free`, `spacexai/grok-4.1-fast-non-reasoning`, `spacexai/grok-4.1-fast-reasoning`, `spacexai/grok-build-0.1`, `xiaomi/mimo-v2.5`, `xiaomi/mimo-v2.5-pro`
- `xiaomi`: `mimo-v2.5`, `mimo-v2.5-pro`, `mimo-v2.5-pro-ultraspeed`
- `xiaomi-token-plan-ams`: `mimo-v2.5`, `mimo-v2.5-pro`
- `xiaomi-token-plan-cn`: `mimo-v2.5`, `mimo-v2.5-pro`
- `xiaomi-token-plan-sgp`: `mimo-v2.5`, `mimo-v2.5-pro`
- `zai-coding-cn`: `glm-4.6v`, `glm-5.3-highspeed`

</details>

## Current provider choices

All entries share the package pin above. Aliases retain their ID in agent files and model lookup. Optional settings are listed in `providers.json`.

| ID | Default required settings | Alternatives / notes |
| --- | --- | --- |
| `anthropic` | `ANTHROPIC_API_KEY` | `ANTHROPIC_AUTH_TOKEN`; `ANTHROPIC_OAUTH_TOKEN`; `ANTHROPIC_FEDERATION_RULE_ID` + `ANTHROPIC_ORGANIZATION_ID` + `ANTHROPIC_IDENTITY_TOKEN_FILE`; API key, existing bearer/OAuth token, or workload identity environment settings. Setup does not log in or refresh OAuth tokens. |
| `openai` | `OPENAI_API_KEY` |  |
| `google` | `GEMINI_API_KEY` | Uses GEMINI_API_KEY (not GOOGLE_GENERATIVE_AI_API_KEY). |
| `moonshotai` | `MOONSHOT_API_KEY` |  |
| `xai` | `XAI_API_KEY` |  |
| `deepseek` | `DEEPSEEK_API_KEY` |  |
| `mistral` | `MISTRAL_API_KEY` |  |
| `groq` | `GROQ_API_KEY` |  |
| `openrouter` | `OPENROUTER_API_KEY` |  |
| `ollama` | None | Install/start Ollama and pull a tool-capable model first. Type its exact model id (including tags). Uses the OpenAI-compatible /v1 API, not Ollama's native chat API; no key required locally. Custom models use conservative text-only, non-reasoning metadata, 32768 context and 4096 output tokens; actual server/model limits may be lower. |
| `gateway` | `AI_GATEWAY_API_KEY` |  |
| `amazon-bedrock` | `AWS_BEARER_TOKEN_BEDROCK` | Folder-scoped setup supports a bearer token only. Native profile/access-key/role alternatives are refused because the pinned adapter can consult machine-level credentials. Configure AWS_REGION/AWS_DEFAULT_REGION explicitly if needed. |
| `ant-ling` | `ANT_LING_API_KEY` |  |
| `azure` | `AZURE_OPENAI_API_KEY`, `AZURE_OPENAI_BASE_URL` | `AZURE_OPENAI_API_KEY` + `AZURE_OPENAI_RESOURCE_NAME`; Set AZURE_OPENAI_API_KEY and AZURE_OPENAI_BASE_URL or AZURE_OPENAI_RESOURCE_NAME. Models may be Azure deployment names. Uses native Responses/Completions catalog APIs; legacy deployment URLs are not supported. |
| `baseten` | `BASETEN_API_KEY` |  |
| `cerebras` | `CEREBRAS_API_KEY` |  |
| `cloudflare-ai-gateway` | `CLOUDFLARE_ACCOUNT_ID`, `CLOUDFLARE_API_KEY`, `CLOUDFLARE_GATEWAY_ID` |  |
| `cloudflare-workers-ai` | `CLOUDFLARE_ACCOUNT_ID`, `CLOUDFLARE_API_KEY` |  |
| `fireworks` | `FIREWORKS_API_KEY` |  |
| `github-copilot` | `COPILOT_GITHUB_TOKEN` | Requires an existing COPILOT_GITHUB_TOKEN; enable the desired model in Copilot. Setup does not perform subscription login. |
| `google-vertex` | `GOOGLE_CLOUD_API_KEY` | `GOOGLE_CLOUD_PROJECT` + `GOOGLE_CLOUD_LOCATION`; `GCLOUD_PROJECT` + `GOOGLE_CLOUD_LOCATION`; `GOOGLE_APPLICATION_CREDENTIALS` + `GOOGLE_CLOUD_PROJECT` + `GOOGLE_CLOUD_LOCATION`; `GOOGLE_APPLICATION_CREDENTIALS` + `GCLOUD_PROJECT` + `GOOGLE_CLOUD_LOCATION`; Google Cloud API key, or project/location plus ADC: place the credential file inside the agent folder and set GOOGLE_APPLICATION_CREDENTIALS to its relative path. No key is needed with ADC. |
| `huggingface` | `HF_TOKEN` |  |
| `kimi-coding` | `KIMI_API_KEY` |  |
| `meta` | `META_API_KEY` |  |
| `minimax` | `MINIMAX_API_KEY` | Global endpoint; minimax-cn is the separate China endpoint. |
| `minimax-cn` | `MINIMAX_CN_API_KEY` |  |
| `moonshotai-cn` | `MOONSHOT_API_KEY` |  |
| `nvidia` | `NVIDIA_API_KEY` |  |
| `opencode` | `OPENCODE_API_KEY` |  |
| `opencode-go` | `OPENCODE_API_KEY` |  |
| `qwen-token-plan` | `QWEN_TOKEN_PLAN_API_KEY`, `QWEN_TOKEN_PLAN_TEAM_API_KEY` |  |
| `qwen-token-plan-cn` | `QWEN_TOKEN_PLAN_CN_API_KEY`, `QWEN_TOKEN_PLAN_TEAM_CN_API_KEY` |  |
| `qwen-token-plan-individual` | `QWEN_TOKEN_PLAN_API_KEY`, `QWEN_TOKEN_PLAN_INDIVIDUAL_API_KEY` |  |
| `qwen-token-plan-individual-cn` | `QWEN_TOKEN_PLAN_CN_API_KEY`, `QWEN_TOKEN_PLAN_INDIVIDUAL_CN_API_KEY` |  |
| `radius` | `RADIUS_API_KEY` |  |
| `together` | `TOGETHER_API_KEY` |  |
| `togetherai` | `TOGETHER_API_KEY` |  |
| `vercel-ai-gateway` | `AI_GATEWAY_API_KEY` |  |
| `xiaomi` | `XIAOMI_API_KEY` |  |
| `xiaomi-token-plan-ams` | `XIAOMI_TOKEN_PLAN_AMS_API_KEY` |  |
| `xiaomi-token-plan-cn` | `XIAOMI_TOKEN_PLAN_CN_API_KEY` |  |
| `xiaomi-token-plan-sgp` | `XIAOMI_TOKEN_PLAN_SGP_API_KEY` |  |
| `zai` | `ZAI_API_KEY` | Z.ai Coding Plan global endpoint, not the general API billing endpoint. |
| `zai-coding-cn` | `ZAI_CODING_CN_API_KEY` |  |

## Other unsupported native entries

- `openai-codex`: Requires OAuth credential storage/login; fresh setup supports environment/ambient auth only.
- `typesafe`: No tool-calling chat catalog.

Unknown providers are refused rather than treated as package names. There is no dynamic package installation or arbitrary provider module loading.

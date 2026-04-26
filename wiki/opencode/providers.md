# Providers

OpenCode supports 75+ LLM providers via the [AI SDK](https://ai-sdk.dev/) and [Models.dev](https://models.dev).

## Setup

1. Add API keys via `/connect` command (stored in `~/.local/share/opencode/auth.json`)
2. Configure in `opencode.json` under `provider`
3. Select model via `/models`

## Provider-Specific Setup

### OpenCode Zen

Curated models by the OpenCode team. Sign up at [opencode.ai/auth](https://opencode.ai/auth).

```
/connect → OpenCode Zen → paste API key → /models
```

Model ID format: `opencode/<model-id>` (e.g., `opencode/gpt-5.1-codex`)

### OpenCode Go

$5 first month, $10/mo subscription for open coding models. Sign up at [opencode.ai/auth](https://opencode.ai/auth).

Model ID format: `opencode-go/<model-id>` (e.g., `opencode-go/kimi-k2.6`)

### Anthropic

`/connect` → Anthropic → select ChatGPT Plus/Max option for browser auth, or manually enter API key.

### OpenAI

`/connect` → OpenAI → select ChatGPT Plus/Pro for browser auth, or manually enter API key.

### GitHub Copilot

`/connect` → GitHub Copilot → navigate to `github.com/login/device` → enter code.

### Google Vertex AI

Environment variables required:
```bash
GOOGLE_APPLICATION_CREDENTIALS=/path/to/service-account.json
GOOGLE_CLOUD_PROJECT=your-project-id
VERTEX_LOCATION=global  # optional, defaults to global
```

### Amazon Bedrock

Environment variables:
```bash
AWS_ACCESS_KEY_ID=XXX AWS_SECRET_ACCESS_KEY=YYY opencode
# or
AWS_PROFILE=my-profile opencode
# or
AWS_BEARER_TOKEN_BEDROCK=XXX opencode
```

Config file (recommended):
```json
{
  "provider": {
    "amazon-bedrock": {
      "options": { "region": "us-east-1", "profile": "my-aws-profile" }
    }
  }
}
```

Authentication precedence: Bearer token > AWS credential chain (profile, access keys, shared credentials, IAM roles, Web Identity Tokens, instance metadata).

### Azure OpenAI

```bash
AZURE_RESOURCE_NAME=XXX opencode
```

Deployment name must match the model name.

### Azure Cognitive Services

```bash
AZURE_COGNITIVE_SERVICES_RESOURCE_NAME=XXX opencode
```

### GitLab Duo

Experimental. Requires Premium or Ultimate GitLab subscription.

```bash
GITLAB_INSTANCE_URL=https://gitlab.company.com
GITLAB_TOKEN=glpat-...
GITLAB_AI_GATEWAY_URL=https://ai-gateway.company.com  # optional
GITLAB_OAUTH_CLIENT_ID=your_application_id  # for self-hosted OAuth
```

Three Claude-based models: `duo-chat-haiku-4-5` (default), `duo-chat-sonnet-4-5`, `duo-chat-opus-4-5`.

### Local Models

#### Ollama

```json
{
  "provider": {
    "ollama": {
      "npm": "@ai-sdk/openai-compatible",
      "name": "Ollama (local)",
      "options": { "baseURL": "http://localhost:11434/v1" },
      "models": { "llama2": { "name": "Llama 2" } }
    }
  }
}
```

#### LM Studio

```json
{
  "provider": {
    "lmstudio": {
      "npm": "@ai-sdk/openai-compatible",
      "name": "LM Studio (local)",
      "options": { "baseURL": "http://127.0.0.1:1234/v1" },
      "models": { "google/gemma-3n-e4b": { "name": "Gemma 3n-e4b (local)" } }
    }
  }
}
```

#### llama.cpp

```json
{
  "provider": {
    "llama.cpp": {
      "npm": "@ai-sdk/openai-compatible",
      "name": "llama-server (local)",
      "options": { "baseURL": "http://127.0.0.1:8080/v1" },
      "models": {
        "qwen3-coder:a3b": {
          "name": "Qwen3-Coder: a3b-30b (local)",
          "limit": { "context": 128000, "output": 65536 }
        }
      }
    }
  }
}
```

### Other Providers

| Provider | Setup |
|----------|-------|
| **302.AI** | `/connect` → 302.AI → API key |
| **Baseten** | `/connect` → Baseten → API key |
| **Cerebras** | `/connect` → Cerebras → API key |
| **Cloudflare AI Gateway** | `/connect` → Cloudflare AI Gateway → Account ID, Gateway ID, API token |
| **Cloudflare Workers AI** | `/connect` → Cloudflare Workers AI → Account ID, API key |
| **Cortecs** | `/connect` → Cortecs → API key |
| **DeepSeek** | `/connect` → DeepSeek → API key |
| **Deep Infra** | `/connect` → Deep Infra → API key |
| **Firmware** | `/connect` → Firmware → API key |
| **Fireworks AI** | `/connect` → Fireworks AI → API key |
| **Groq** | `/connect` → Groq → API key |
| **Hugging Face** | `/connect` → Hugging Face → token |
| **Helicone** | `/connect` → Helicone → API key. Custom models via `npm: "@ai-sdk/openai-compatible"` |
| **IO.NET** | `/connect` → IO.NET → API key |
| **MiniMax** | `/connect` → MiniMax → API key |
| **Moonshot AI** | `/connect` → Moonshot AI → API key |
| **Nebius Token Factory** | `/connect` → Nebius Token Factory → API key |
| **NVIDIA** | `/connect` → NVIDIA → API key. On-prem: set `baseURL` to `http://localhost:8000/v1` |
| **OpenRouter** | `/connect` → OpenRouter → API key. Preloaded models, custom via config |
| **LLM Gateway** | `/connect` → LLM Gateway → API key |
| **SAP AI Core** | `/connect` → SAP AI Core → service key JSON. Or `AICORE_SERVICE_KEY` env var |
| **STACKIT** | `/connect` → STACKIT → auth token |
| **OVHcloud AI Endpoints** | `/connect` → OVHcloud AI Endpoints → API key |
| **Scaleway** | `/connect` → Scaleway → API key |
| **Together AI** | `/connect` → Together AI → API key |
| **Venice AI** | `/connect` → Venice AI → API key |
| **Vercel AI Gateway** | `/connect` → Vercel AI Gateway → API key |
| **xAI** | `/connect` → xAI → API key |
| **Z.AI** | `/connect` → Z.AI → API key |
| **ZenMux** | `/connect` → ZenMux → API key |
| **Ollama Cloud** | `/connect` → Ollama Cloud → API key. Must `ollama pull` model first |

## Generic Provider Config

```json
{
  "provider": {
    "provider-id": {
      "npm": "@ai-sdk/openai-compatible",  // optional, for custom providers
      "name": "Display Name",
      "options": {
        "apiKey": "{env:PROVIDER_API_KEY}",
        "baseURL": "https://api.example.com/v1",
        "timeout": 60000,
        "chunkTimeout": 30000
      },
      "models": {
        "model-id": {
          "name": "Model Display Name",
          "options": { "reasoningEffort": "high" },
          "variants": {
            "high": { "reasoningEffort": "high" },
            "low": { "reasoningEffort": "low" }
          }
        }
      }
    }
  }
}
```

## Custom Providers

Any OpenAI-compatible API can be used by specifying `npm: "@ai-sdk/openai-compatible"` and setting `baseURL`.

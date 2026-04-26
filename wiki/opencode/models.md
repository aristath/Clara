# Models

## Selecting a Model

Run `/models` in the TUI to see available models. Model IDs use the format `provider/model-id`.

## Setting a Default

```json
{ "model": "anthropic/claude-sonnet-4-5" }
```

## Recommended Models

- GPT 5.2
- GPT 5.1 Codex
- Claude Opus 4.5
- Claude Sonnet 4.5
- Minimax M2.1
- Gemini 3 Pro

## Model Configuration

### Global Options

```json
{
  "provider": {
    "openai": {
      "models": {
        "gpt-5": {
          "options": {
            "reasoningEffort": "high",
            "textVerbosity": "low",
            "reasoningSummary": "auto",
            "include": ["reasoning.encrypted_content"]
          }
        }
      }
    },
    "anthropic": {
      "models": {
        "claude-sonnet-4-5-20250929": {
          "options": {
            "thinking": { "type": "enabled", "budgetTokens": 16000 }
          }
        }
      }
    }
  }
}
```

### Variants

Many models support multiple variants:

**Anthropic**: `high` (default), `max`
**OpenAI**: `none`, `minimal`, `low`, `medium`, `high`, `xhigh`
**Google**: `low`, `high`

Custom variants:

```json
{
  "provider": {
    "openai": {
      "models": {
        "gpt-5": {
          "variants": {
            "thinking": { "reasoningEffort": "high", "textVerbosity": "low" },
            "fast": { "disabled": true }
          }
        }
      }
    }
  }
}
```

Cycle variants with `variant_cycle` keybind (default: `ctrl+t`).

## Model Loading Priority

1. `--model`/`-m` CLI flag
2. `model` key in config
3. Last used model
4. First model using internal priority

## Agent Model Override

Agents can override the global model:

```json
{
  "agent": {
    "plan": { "model": "anthropic/claude-haiku-4-5" }
  }
}
```

Subagents inherit the primary agent's model if not explicitly set.

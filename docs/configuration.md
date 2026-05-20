# Configuration

Settings control the LLM endpoint, MCP servers, workspace path, memory injection, the activity heartbeat interval, and post-run hooks.

Avatar integration is split across the same boundary as the runtime services. Clara stores avatar rules in `~/.clara/app.sqlite`; the kiosk reads renderer configuration from `apps/avatar-kiosk/config.json`. Clara connects to the kiosk with `CLARA_AVATAR_BASE_URL`, `CLARA_AVATAR_TOKEN`, and `CLARA_AVATAR_TIMEOUT_MS`.

## Ownership

Settings are split by ownership.

Device settings live in `~/.clara/app.sqlite` and are loaded through

User preferences live in `~/.clara/users/<user-id>/settings.json` and are

| `CLARA_SUMMARIZER_MODEL` | `Xenova/multilingual-e5-small` | Local extractive summary embedding model |

| `CLARA_TRANSFORMERS_CACHE` | `~/.clara/models/transformers` | Transformers.js model cache directory |

| `CLARA_AUTONOMY_INTERVAL_MS` | `300000` | Idle autonomy interval in milliseconds |

| `ACTIVITY_HEARTBEAT_MS` | `1500` | Default activity heartbeat interval in milliseconds; editable in Settings -> Device Runtime |

  "workspace": "~/.clara/users/user-1",

~/.clara/

User agents and skills use shared overlay files under `~/.clara/agents` and `~/.clara/skills`. User tasks are Markdown files in `~/.clara/tasks`.

Core task definitions are read-only in the UI. Edit them in the repo so assistant-owned behavior remains version-controlled.

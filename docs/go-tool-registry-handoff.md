# Native tool registry and invocation

## Ownership and callers

`packages/core/domains` owns the actual built-in/contextual registry, schemas,
normalization, permissions, argument/path preparation, tool callback policy and
result shaping. The captured catalog has 105 built-in and six contextual entries;
dynamic MCP tools are discovered separately. Configured descriptions and copied
playbook schemas use their actual native source owners.

The thin `tools/registry.ts` facade dispatches through the existing canonical
execution host. Foreground chat, generic agents, queued jobs, playbook tool steps,
selected agent contexts, MCP calls and `/api/tools` use the same native boundary.
The replaced callback modules and callback arrays are removed. Remaining helper
exports serve actual non-registry consumers; they do not register another tool.

Each domain retains its authoritative store. In particular, media uses the shared
Core owner, and playbook editors, metadata, schemas and hashes share one definition
engine. Shared filesystem primitives live in `packages/storage`. No second media
catalogue, tool dispatcher, durable ledger or host-wide lease manager is added.

The existing invocation receipt retains Go-authored continuations and accepted
outcomes until canonical settlement. Native jobs mirror newly learned source
observations before acknowledging their result. Opaque definition guards are
global observations, not recursively nested job results. Unavailable known sources
retain affected work for repair while healthy discovery remains available.

## Remaining physical adapters

These finite operations use the current execution owner through data effects.
They retain physical handles and raw outcomes, not complete TS tool policy.

| Effect                                                                | Remaining responsibility                                                                              | Removal milestone            |
| --------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------- | ---------------------------- |
| `playbook-agent`, `agent`, `model-completion`                         | Existing agent/script execution handle and model transport; selected agents use the native model loop | M4.1                         |
| `subconscious-completion`                                             | Existing model transport and busy tracking                                                            | M5.2–M5.3                    |
| `tool-playbook`, `playbook-run`, `playbook-read`                      | JavaScript runner, manual-run wait/cancel and raw run reads                                           | M4.1–M4.5                    |
| `render-image`, `render-video`, `poll`, `cancel`                      | Provider generation handles and backend settlement                                                    | M4.4–M4.5                    |
| `media-process`                                                       | Existing codec/process wrappers                                                                       | M4.4                         |
| `media-preset-update`                                                 | Existing breathing-preset editor                                                                      | M5.6                         |
| `mcp-connect`, `mcp-call`, `mcp-search`                               | Live generation lease and native MCP worker transport                                                 | M5.10; playbook callers M4.1 |
| `shell`                                                               | Existing native process client                                                                        | M4.1                         |
| `url-summarizer`                                                      | HTTP client for the independent Rust service                                                          | M5.9                         |
| `audio-request`, `audio-capture`, `speech-prepare`, `speech-playback` | Audio transport, capture and playback handles                                                         | M5.5                         |
| `display-request`, `display-speech`                                   | Phone transport and speech forwarding                                                                 | M5.7; speech M5.5            |
| `sound`, `lighting`                                                   | Existing playback/controller handles                                                                  | M5.6                         |
| `presence-dates`, `json-error`                                        | JavaScript date/value and diagnostic compatibility                                                    | M7.3                         |

The M3.4 execution host is integrated for qualification with this registry. Broader live subscriptions and delivery remain M3.5–M3.6.
The combined source still requires its final checks and coordinated idle cutover.

The committed image-preset and Songya classification features are included.
Image schemas retain the captured TypeScript contract for ordered preset
combinations. Songya's authoritative per-user schemas flow through native MCP
presentation. Foreground tools and internal MCP clients share native argument
normalization and classification-user binding; omitted record ownership remains
omitted on memory/story updates. Selected connections and accepted outcomes keep
their original invocation identity across owner replacement.

## Qualification

Captured predecessor fixtures cover catalog/schema contracts, direct callbacks,
discovery, selected agents, raw workflows and loop/result readers. Actual caller
tests cover nested execution, canonical job dispatch, MCP generation lifetime,
profile permissions, saved results and media. Recovery tests kill the real Core
process with accepted writes/model/MCP results retained, repair unavailable copied
definitions and presentation sources, and check that accepted effects occur once.

Focused checks are not the final gate. Record the final unchanged four-review round, normal-hook results,
integrated/deployed revision and brief production proof here before completion.

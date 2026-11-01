# Inline actions

Go owns shortcode recipes, normalization and argument mapping, incremental
parsing, target/schema checks, correction syntax, invocation planning and result
identities. Core's [adapters](../../src/lib/server/shortcodes) retain live
permissions, tool/playbook execution, model-facing wording and receipt rendering.
The web and Android clients render the existing structured parts; neither
executes historical markup.

Recipes remain JSON files in the configured Clara directory's `shortcodes/`
folder. Direct edits take effect on the next generation. Existing raw-text SHA256
revisions, normalized JSON field order, private permissions, `.history/` files and
one-time installer markers remain unchanged. No new data files or configuration
variables are introduced. All filesystem mechanics use [storage](../storage).

Core queues mutations per recipe, so a blocked edit does not hold up other
recipes. It retains prepared before/after bytes and directory
identity through native interruption. Publication reconciles matching contents
and completes history and directory flushes before acknowledgment. A conflicting
edit stays a conflict; an unavailable store is not an empty replacement. Retained
requests survive native-worker failure, not a Core process crash. Installation
preserves edits and deletions and retries recoverable failures while unrelated
services continue starting.

The streaming adapter retains acknowledged input and sends only the next chunk
in ordinary operation. After native state loss it reconstructs the parser from
that input without delivering historical callbacks again. Sequence acknowledgments
cover lost replies. Offsets count UTF16 code units, and text/invocation emissions
retain their order across chunks. Native parser events carry invocation plans, so
Core persists each action intent before emitting following text. Unfinished
action bodies are appended and scanned incrementally rather than copied and
rescanned for every chunk. Parser state is released on completion,
cancellation and application errors. Existing action identities, conversation
receipts and job recovery prevent replaying accepted actions; this package adds
no execution ledger or dispatcher.

`testdata/domain.json`, `parser.json`, `store.json` and `runtime.json` capture the
TypeScript predecessor at `dcdcde89a5a833db2805edb279bd7de31597f50e`.
They cover domain outputs, streaming emissions at different UTF16 chunk boundaries,
exact recipe/history bytes and modes, and execution identities/result keys.
An unavailable recipe directory now produces a diagnostic instead of an
authoritative empty inventory, history or successful deletion. Domain validation
messages are preserved; filesystem and malformed-JSON diagnostics use the native
libraries' wording.

Native tests and actual worker-kill integration tests exercise lost replies,
parser reconstruction and publication recovery.

Build with `npm run shortcodes:build`; check with `npm run shortcodes:check`.
The executable uses the existing supervised JSON-line bridge.

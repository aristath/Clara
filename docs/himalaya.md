# Himalaya email tools

Clara exposes the complete Himalaya **v2.2.1** CLI: **195 native operations**,
plus version, help, process status/input/cancellation and reply-all helpers
(**201 tools**). The catalog includes the optional m2dir backend as well as
IMAP, SMTP, JMAP, Gmail, Microsoft Graph, Maildir, mbox, ManageSieve and pimdir.
It covers account configuration/checks, shared mail operations, every
protocol-specific command and the completion/manual/JSON-schema utilities.

## Command and argument mapping

`data/himalaya/commands.json` is extracted from the v2.2.1 Clap command parser
with the default features plus `m2dir`. Its source commit is
`5b12b2a8c2c253b98f15c46610ad74cba2a182bc`. Each canonical leaf gets a tool
named `himalaya_` followed by its command path with underscores, for example
`himalaya_gmail_settings_filters_create`. Aliases resolve to the same native
operation and do not need duplicate tools. Help and version have dedicated tools.

CLI long option names become snake_case parameters (`--page-size` becomes
`page_size`). Positionals retain their parser names. Repeatable options and
variadic positionals accept arrays; message and mailbox IDs stay opaque strings.
Enums, booleans, integers and required arguments come from the parser.
Descriptions in `data/llm-strings.json` describe the native operations and arguments.
Himalaya retains responsibility for cross-option conflicts and backend semantics.

The shared commands are in the Email capability group. Protocol-specific groups
such as Email IMAP and Email GMAIL contain their respective tools. All groups use
Clara's existing capability discovery and dispatch.

All native options are exposed, including `config` (an ordered array of configuration
paths), `account`, `backend`, logging and output options. Without overrides, Himalaya
uses its existing environment and configuration. `CLARA_HIMALAYA_BIN` overrides the
executable; otherwise Clara checks `~/.local/bin/himalaya`, `~/.cargo/bin/himalaya`
and PATH, in that order.

## Input, output and process lifecycle

Every native tool also accepts `stdin`, `stdin_base64`, `cwd`, `timeout_seconds`
and `background`. Standard input is passed verbatim through a pipe. `stdin_base64`
accepts binary MIME or other bytes. Executables run with an argument vector,
without a shell. Foreground calls close stdin after the supplied input; background
calls keep it open until `himalaya_process_input` is called with `close=true`.

JSON output is enabled by default. Set `json=false` for native plain text, raw MIME
composition, or raw-message reads. Results include parsed JSON when available,
exit code, signal, timeout/cancellation reason, process ID and captured streams.
Streams are saved completely in the calling user's `himalaya/results` directory;
inline previews are limited to 64 KiB each. Larger results remain accessible through
the returned file paths and existing file tools. This preserves large messages and
downloads without filling model context. Native attachment download results report
the paths written by Himalaya.

Background calls return immediately. Process status/input/cancel tools are scoped
to the originating Clara user. Finished handles remain available for an hour;
output files persist. The default timeout is 120 seconds, or 600 for configuration;
zero disables it. Server shutdown terminates active processes. Timeouts, cancellation
and command failures retain captured output. Commands are executed once; there is
no transport-level retry. A native “Message sent, but saving a copy … failed” result
includes `sent=true` and `saveCopyFailed=true` even though the exit code is nonzero.

The configure tool starts a terminal-backed process. Read its prompts with process
status and submit exact answers or terminal key sequences with process input.
With default JSON output, the wizard returns the generated TOML document. With
`json=false`, stdout also uses the terminal and the native save/append prompts work.

## Composition details

`himalaya_message_reply_all` derives recipients from Reply-To/From plus the original
To/Cc, excludes the configured sending identity and optional `self_addresses`, and
deduplicates them. Explicit To or Cc arrays override the corresponding derived list.
Native reply supplies In-Reply-To/References and handles preview, save or send.

Native reply's JSON preview contains decoded composer fields, not the thread headers.
For a reply saved or sent later, retain its **raw MIME** (`json=false`) and pass that
to message add/send, or use native reply's `save`/`send` options directly. A composed
message saved in Drafts does not automatically acquire the draft flag: message add
accepts `flag=["draft"]`, and flag add can set it separately. Native message delete
moves to trash first, and deletes permanently when already in trash. Mailbox creation,
rename and deletion use the backend-specific commands.

## Installation and verification

Run `scripts/provision-clara-himalaya.sh` to build and install v2.2.1 with all backends,
including m2dir. The script verifies the source archive SHA256, builds with Cargo.lock,
checks the executable's version and every backend, backs up the existing executable,
and replaces it atomically. Account files remain intact. A prebuilt binary can be
provided with `CLARA_HIMALAYA_PREBUILT` and its mandatory
`CLARA_HIMALAYA_PREBUILT_SHA256`. Installation requires Linux build tools, Cargo and
Python 3 for the interactive bridge.

Ordinary unit tests exercise the catalog and subprocess transport without credentials.
Run the native contract tests with a full binary:

```bash
CLARA_HIMALAYA_TEST_BIN="$HOME/.local/bin/himalaya" npx vitest run src/lib/server/tools/himalaya.native.test.ts
```

The native suite independently walks the installed command tree, compares every leaf
with the tool manifest and exercises dispatch against isolated local mailboxes and a
terminal-backed configuration wizard. Provider-specific commands require an account
configured for that backend; tool availability does not imply that every provider is
configured on this machine.

Upstream references: [v2.2.1 release](https://github.com/pimalaya/himalaya/releases/tag/v2.2.1),
[tagged source](https://github.com/pimalaya/himalaya/tree/v2.2.1),
[configuration sample](https://github.com/pimalaya/himalaya/blob/v2.2.1/config.sample.toml).
The extracted command documentation is covered by the included upstream MIT license
in `data/himalaya/LICENSE-MIT.txt`.

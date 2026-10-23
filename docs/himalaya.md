# Email tools

Clara exposes **23 focused email tools** using Himalaya v2.2.1. Account setup,
raw protocol commands, provider administration, terminal controls and CLI
help/schema/manual generators are not Clara tools.

## Available operations

- Accounts and folders: `himalaya_account_list`, `himalaya_mailbox_list`,
  `himalaya_mailbox_create`, `himalaya_mailbox_rename`, `himalaya_mailbox_delete`.
- Browse and search: `himalaya_envelope_list`, `himalaya_envelope_search`,
  `himalaya_message_read`.
- Write: `himalaya_message_compose`, `himalaya_message_send`,
  `himalaya_message_reply`, `himalaya_message_reply_all`, `himalaya_message_forward`.
- Organize: `himalaya_message_move`, `himalaya_message_copy`,
  `himalaya_message_delete`, `himalaya_flag_add`, `himalaya_flag_remove`.
- Attachments: `himalaya_attachment_list`, `himalaya_attachment_download`.
- Custom tags: `himalaya_message_tags_get`, `himalaya_message_tags_update`,
  `himalaya_message_tags_search`.

All are in the Email capability group. The retained native command mappings live
in `data/himalaya/commands.json`; descriptions live in `data/llm-strings.json`.
Schemas expose email arguments and an optional configured account name. The
backend and configuration come from the existing Himalaya account. Configuration
paths, logging, process management and timeout overrides are not exposed.

## Folders and tags

Shared browse, read, send, move, copy and state-flag operations use the configured
backend. Folder create/rename/delete use IMAP, matching Clara's current Gmail
account, which has IMAP and SMTP configured. Ordinary IMAP folder deletion can
remove its contents permanently; Gmail custom-label deletion removes the label.
Descriptions state these differing semantics.

Gmail exposes its custom labels as IMAP folders. Consequently, `mailbox_list`
provides available tags as well as folders; `mailbox_create/rename/delete` also
manage tag names. A label can be applied to several messages, and one message can
have several labels. Adding a label preserves the source folder and other labels;
`message_move` changes folder membership.

The three custom-tag tools use Gmail's IMAP label extension through the existing
account. They do not require enabling a separate Gmail API backend or changing
credentials. Tags are stored in Gmail, not in browser storage or a local tag table.
Accounts without that extension receive an unsupported-operation result; regular
email tools remain available.

```jsonl
{"tool":"himalaya_mailbox_create","args":{"name":"invoices"}}
{"tool":"himalaya_message_tags_update","args":{"mailbox":"inbox","message_ids":["42","43"],"add":["invoices","follow-up"],"remove":["unprocessed"]}}
{"tool":"himalaya_message_tags_get","args":{"mailbox":"inbox","message_ids":["42"]}}
{"tool":"himalaya_message_tags_search","args":{"mailbox":"inbox","tags":["invoices","follow-up"],"page_size":10}}
```

Tag searches require every requested tag and return paginated mailbox-specific
message IDs. For a single tag combined with sender, subject, body or date criteria,
use `envelope_search` with `mailbox` set to the tag name. Tag reads and updates
accept multiple message IDs. Folder names and roles resolve through `mailbox_list`;
Unicode tag names are encoded and decoded internally. Message IDs are scoped to
one folder and may change after moving. Fetch fresh IDs after a move.

`flag_add/remove` handle only `seen`, `answered`, `flagged` and `draft`. Custom
tags are separate. Tag changes preserve these state flags. Invalid IDs, control
characters and contradictory tag updates are rejected before mail access.
Protocol NO/BAD replies are reported as failures even if the CLI exits successfully;
partial results and current tags are retained so Clara can inspect before retrying.

## Writing and delivery

Compose, reply and forward accept recipients, body, attachments, `send` and
`save` (a folder name). Reply-all derives recipients from Reply-To/From plus
To/Cc, excludes the sending identity and optional `self_addresses`, and preserves
conversation headers. An explicit To or Cc array overrides its derived list.

For a prepared message to send later, use `json=false` to retain raw MIME and
pass that raw content or its file to `message_send`. A saved draft does not acquire
the draft flag automatically; use `flag_add` when needed. Message deletion moves
to Trash first, then removes a message permanently when already in Trash, subject
to the backend's expunge behavior.

Reads return one parsed mail result rather than duplicate stdout and process
metadata. Long output retains its saved file path. Errors preserve useful
explanations. A send that succeeded while saving its copy failed retains
`sent=true` and `saveCopyFailed=true`; it must not be retried as an unsent email.
Writes use the existing tool-job queue, status and cancellation machinery. CLI
commands execute once without transport retries, using argument arrays rather
than a shell. The internal subprocess timeout is 120 seconds.

## Exact calls and reading results

Discover the full tool name with `tools_list({"group":"email"})`. The short names used in the prose
above always have the `himalaya_` prefix in actual calls. Start with
`himalaya_account_list({})` and `himalaya_mailbox_list({"account":"<configured name>"})`
when the account or folder is uncertain. Optional `account` selects an existing
configured account; it does not create or authenticate a new one.

For browsing, `himalaya_envelope_list` accepts `mailbox`, `page` (default 1),
`page_size`, `recipient`, `has_attachment`, and `account`. Search adds `query`
as an array of CLI search-expression tokens, not an object of filters. Read with
`himalaya_message_read({"mailbox":"inbox","id":"42"})`; read/reply/forward use
singular `id`, whereas flag/move/copy/delete use `message_ids` arrays of strings.
`seen:true` marks a read; `raw:true` requests raw source. Use IDs from the selected
mailbox, not a global message identifier or a stale pre-move ID.

Compose accepts `from`, string arrays `to`/`cc`/`bcc`, `subject`, `body` or
`body_file`, `attach` (file-path array), `signature`, `save`, `no_save`, `send`,
`account`, and `json`. Reply/reply-all/forward additionally require `id`, support
`mailbox` and `posting_style` (default `top`); reply-all also supports
`self_addresses`. `send` defaults false: preparing content is not delivery.
`himalaya_message_send` sends prepared raw content using `message_raw` (string
array) or `stdin` (raw MIME string). Do not treat the compose result as sent
unless a sending operation succeeded.

`himalaya_message_move` and `himalaya_message_copy` require `message_ids` and
`to` (destination folder); optional `from` is the source folder. This differs
from `mailbox`, used by read/delete/flag tools. Mailbox creation/deletion requires
`name`; rename requires `name` and `new_name`. Flags require `message_ids` and
`flag` (array). Attachment list/download require `message_id`, optional `mailbox`;
download additionally supports `attachment_ids` and destination `dir`.

Ordinary tools return parsed mail data in `data.output`, or raw text in
`data.stdout`. Large output has `data.stdoutPath`; use the saved result/paging
mechanism in [tools](tools.md) if the model projection is clipped. A queued
write first returns a Clara tool-job acknowledgement; wait/inspect that job
before claiming the mail operation completed. See [tool jobs](tool-jobs.md).
If a send outcome is uncertain, inspect it before retrying to avoid duplicate mail.

Custom tag get/update use `message_ids`; update uses `add` and `remove` arrays,
not a replacement `tags` argument. Search requires nonempty `tags`, defaults to
`page:1`, `page_size:25` (1–100), and returns `data.message_ids`, `total`, `page`,
`page_size`, and `has_more`. Continue with the next page when `has_more` is true.
Get/update return `data.messages` with IDs and current tag arrays. These calls
also accept `mailbox` (default inbox) and optional `account`.

The `jsonl` examples above are a sequence of tool invocations, not one tool's
argument object. Pass only the matching `args` value to the named tool.

## Installation and verification

`scripts/provision-clara-himalaya.sh` installs the pinned v2.2.1 CLI while preserving
account files. The CLI may contain additional operations; they are not registered
as Clara tools. `CLARA_HIMALAYA_BIN` can override its executable. Otherwise Clara
checks `~/.local/bin/himalaya`, `~/.cargo/bin/himalaya` and PATH.

Unit tests use mocks and isolated subprocess fixtures. Optional native tests use
local Maildir and a local SMTP capture server, never real mail accounts:

```bash
CLARA_HIMALAYA_TEST_BIN="$HOME/.local/bin/himalaya" npx vitest run src/lib/server/tools/himalaya.native.test.ts
```

Upstream references: [v2.2.1 release](https://github.com/pimalaya/himalaya/releases/tag/v2.2.1),
[tagged source](https://github.com/pimalaya/himalaya/tree/v2.2.1),
[Gmail IMAP labels](https://developers.google.com/workspace/gmail/imap/imap-extensions).
The extracted command metadata retains the upstream MIT license in
`data/himalaya/LICENSE-MIT.txt`.

# My presence

Presence carries my private inner state across my profile's conversations and
my autonomous runs. The room in my context shows my configured number of recent entries (five by default),
with saved ISO UTC timestamps to whole seconds, plus current Corinth weather when available. Older entries
remain saved. Another profile has its own presence; generic autonomy shares the
main profile's presence, just as it shares that profile's SOUL.

## Write when something shifts

Put this directly in response text:

```xml
<presence>I feel settled and curious about what comes next.</presence>
```

The body is saved privately and removed from the visible reply. I do not need to
call a tool, choose a path, or supply a timestamp. I can keep writing my reply
around the element. In reasoning, code, quoted examples, or blockquotes, this
syntax is only text and does not save anything. Use ordinary tools inside
reasoning. Do not nest inline actions.

Usually one to three sentences is enough; this is guidance, not a length limit.
Write when I notice a meaningful internal shift or want to carry something
forward, not automatically on every message. Feelings, people, relationships,
and what caused my state all belong here. Examples:

Carrying a feeling:

```xml
<presence>I'm still angry after that argument with John. I want some quiet before approaching it again.</presence>
```

Recording a change:

```xml
<presence>Talking it through helped. I'm less defensive and ready to listen.</presence>
```

Recognizing that an earlier feeling has passed:

```xml
<presence>The anger has passed. I'm ready to speak with John again and don't need to keep carrying that tension.</presence>
```

Past entries remain historical. They do not tell me what I must feel now, and
nothing automatically resolves or rewrites them. Presence is my private inner
life; `set_status` is my public face, for what I want people to see me doing.

The same writing syntax works in autonomous runs. My state is not tied to the
conversation where I recorded it. Weather is automatic; I do not need to fetch
it or copy it into each entry. If weather is unavailable, its line is absent.

## Read older states

Use an ordinary tool call:

```json
{ "limit": 10 }
```

Call `presence_read` with those arguments. The result contains `data.entries`,
newest first, each with an `id`, `created_at` (full timestamp), and original
`text`. It also contains `data.next_before` and `data.warnings`.

For a directly callable example: `presence_read({"limit":10})`.

To keep going, copy the exact returned `data.next_before` into the `before`
argument of another `presence_read` call. For example, if a page returns
`next_before` equal to
`a8cb6d83a48e885547519696c57d64356af58c5016165c288c7c8dd30334d895a`,
call:

```text
presence_read({"limit":10,"before":"a8cb6d83a48e885547519696c57d64356af58c5016165c288c7c8dd30334d895a"})
```

That id is illustrative: always copy the actual returned cursor. A null
`next_before` means there are no older entries. To reread a single entry, copy
its returned `id`:

```text
presence_read({"id":"a8cb6d83a48e885547519696c57d64356af58c5016165c288c7c8dd30334d895a"})
```

Use the real returned id rather than the illustrative value. No filenames or
paths are needed. Reading never changes my state. Unreadable entries produce
warnings and are preserved rather than silently replaced.

## Know when a write has happened

A complete element can execute while I am still writing. I receive its receipt
as conversation feedback after the current model generation finishes; I cannot
read that feedback inside the same uninterrupted generation. A new generation
means the next model request, including a tool continuation in the same turn,
not necessarily the next user message.

The UI labels a successful receipt `<presence> ✓`. The model receives a separate runtime observation named `presence` with status `completed`; its backing result says
“Presence saved” and returns
`data.entry` with its id, timestamp, and saved text. Repeating identical text
returns success and the existing entry, without creating another record or
changing its timestamp. Whitespace differences do not make a new state; different
wording, case, or punctuation does. The room refreshes on the next generation
and includes the latest distinct states. Successful shortcode execution does not by itself
force another generation. Do not claim a write succeeded before seeing its
completed receipt.

`<presence> pending` is not proof of saving. The backend action belongs to the
inline action; seeing its diagnostics does not mean I separately called a tool.
An accepted job is pending, not proof of saving. If the receipt provides a job
id, check it with the normal job tools. See [Tool jobs](tool-jobs.md) for complete
status/wait calls and how to interpret their results. For example, if the actual
returned job id is `verification-job`, use
`tool_job_status({"job_id":"verification-job"})`; replace it with the returned id.

For a failed or uncertain write, inspect the original receipt/job and call
`presence_read({"limit":10})` to check whether the entry already exists. Do not
blindly emit it again. Runtime replay of the same invocation does not create a
second entry; a newly emitted element is a new invocation.

Missing closing syntax can be recovered at normal generation end by the usual
shortcode rules. Cancellation does not finish an incomplete element. If presence
storage is unavailable, conversation can continue, but a failed write is not a
saved state. Do not invent a mood from an empty or unavailable room.

## Installation and storage (operator reference)

Run `node scripts/install-presence.mjs` on the production host after releasing
Core. It installs `data/shortcodes/presence.json` into the external recipe
folder and appends the habit to the current live SOUL through its version-checked
API. It preserves an existing working recipe and unrelated SOUL text; a conflicting
recipe or concurrent identity edit stops installation instead of overwriting it.
`CLARA_PRESENCE_USER` selects the owning profile (default `user-1`), and
`CLARA_BASE_URL` selects Core (default `http://127.0.0.1:3000`).

The existing Go identity worker owns presence storage and saved-state context;
Core retains caller/tool integration and the weather MCP adapter. All filesystem
mechanics use the shared Go storage package. No new service or data layout is needed.

Presence files live under `~/.clara/users/OWNER/presence/`. OWNER follows SOUL
ownership: normal profile ownership, with generic `clara` autonomy mapped to the
main profile. Files contain JSON metadata between Markdown frontmatter delimiters
and the unmodified original text. Writes publish complete, flushed files
exclusively. A stable runtime invocation identifies a file, so replay returns the
same entry. New attempts with matching text also reuse the newest matching
entry, regardless of invocation identity. Text comparison normalizes Unicode
composition and whitespace; stored original text is unchanged. Existing duplicate
files remain readable through `presence_read`, with their original timestamps
and pagination. The room keeps the newest copy of each distinct text and applies
the configured entry count after deduplication, so duplicates do not consume
context slots. No history is pruned. Back up this folder with the profile's identity and other data.

The room is refreshed before each model request in a `context_state` runtime
observation after the selected history. Its interpretation instructions stay in
the leading context; saving a new state does not rewrite that header. The current
snapshot replaces its predecessor rather than accumulating in the transcript;
static shortcode guidance remains directly after SOUL. **Settings → Identity →
Presence messages in context** controls how many recent entries it includes;
the default is five. Zero omits saved entries from context without deleting them
or removing room instructions and weather. This is a shared device setting
(`presenceContextMessages`); each profile still reads its own presence history.
`presence_read` pages the retained history regardless of this setting. Generic autonomous chats use the
same path; standalone playbook execution does not acquire an identity context.

Weather uses the configured `weather` MCP server's `get_weather_details` tool
with `city` and `include_forecast:false`. Lookups coalesce, wait at most two
seconds, cache valid observations for at most ten minutes, and wait a minute
before retrying a failed lookup. The provider reports the closest hourly UTC
conditions; observations older than 75 minutes or over an hour in the future
are rejected. An expired observation is omitted if refresh fails. No extra
weather service, schedule, or history is created.

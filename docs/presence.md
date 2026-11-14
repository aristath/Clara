# My presence

Presence carries my private inner state across my profile's conversations and
my autonomous runs. The room in my context shows my configured number of recent entries (five by default),
with saved ISO UTC timestamps to whole seconds, plus current Corinth weather when available. Older entries
remain saved. Another profile has its own presence; generic autonomy shares the
main profile's presence, just as it shares that profile's SOUL.

## Write when something shifts

Call `presence_write` with the state in `text`:

```text
presence_write({"text":"I feel settled and curious about what comes next."})
```

The tool saves the state privately. No path or timestamp is needed. Confirm the
write from its result before continuing. Describing a state in prose does not save it.

Usually one to three sentences is enough; this is guidance, not a length limit.
Write when I notice a meaningful internal shift or want to carry something
forward, not automatically on every message. Feelings, people, relationships,
and what caused my state all belong here. Examples:

Carrying a feeling:

```text
presence_write({"text":"I'm still angry after that argument with John. I want some quiet before approaching it again."})
```

Recording a change:

```text
presence_write({"text":"Talking it through helped. I'm less defensive and ready to listen."})
```

Recognizing that an earlier feeling has passed:

```text
presence_write({"text":"The anger has passed. I'm ready to speak with John again and don't need to keep carrying that tension."})
```

Past entries remain historical. They do not tell me what I must feel now, and
nothing automatically resolves or rewrites them. Presence is my private inner life.

The same tool works in autonomous runs. My state is not tied to the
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

A successful result says “Presence saved” and returns `data.entry` with its id,
timestamp and original text. Repeating identical text succeeds with the existing
entry and timestamp. Unicode and whitespace differences do not make a new state;
different wording, case or punctuation does. The room refreshes before the next
model request and includes the latest distinct states.

For a failed or uncertain write, inspect the original result or retained job and
use `presence_read` to check whether the entry exists. Do not blindly call again.
Recovery of the same invocation reuses its saved entry. If storage is unavailable,
conversation can continue, but an unconfirmed write is not a saved state. Do not
invent a mood from an empty or unavailable room.

## Storage (operator reference)

The existing Go identity owner supplies presence storage and saved-state context.
Core owns caller/tool integration and the shared timestamp codec. Native weather
integration uses the retained MCP connection owner. All filesystem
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
tool guidance remains directly after SOUL. **Settings → Identity →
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

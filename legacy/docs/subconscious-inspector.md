# Subconscious inspector

The primary account can open subconscious controls and a read-only inspector by clicking the 🧠 indicator
in the bottom resource bar, or focusing it and pressing Enter or Space. It remains
available while the subconscious is idle or its model is unavailable. The activity
indicator also includes context processing, which may have no private conversation.

The primary account is selected by `server.defaultUserId` in
[runtime settings](../data/runtime.json). Other accounts see the activity indicator but
cannot open the inspector. Every inspection endpoint independently requires a
valid primary-account browser login; service credentials and identity headers do
not grant inspection access.

## Enable or disable runs

The button at the top enables or disables new private thought and autonomy runs
for the device. The master switch is saved as `subconsciousEnabled` in shared
settings and survives restarts. It defaults to enabled. Individual autonomy
settings and schedules are retained when it is disabled.

Work already in progress can finish. Private continuations stay durably queued
until the switch is enabled again; foreground chat and its ordinary tools remain
available. Reading recorded history is always available.

`GET` and `POST /api/subconscious/control` require the same primary-account browser
login as the inspector. POST accepts `{ "enabled": false }` or `{ "enabled": true }`.
The toggle changes only the master switch; inspecting recorded sessions remains
read-only.

## What it shows

The session list contains thought-specific private sessions and independent
self-directed sessions belonging to the internal Clara profile, including
archives. Filter by type or archive status, or find a session by name, ID or source
conversation. Each entry includes dates, status and its accessible source.

- **Thinking** displays the saved conversation in order, including reasoning,
  responses, tool calls, results and errors. Expand Thinking to read saved
  reasoning, action receipts for details, or Stored message parts for the exact
  canonical data. Attachments remain represented by their recorded metadata.
  Returned contributions appear separately. Request-only harness observations and
  continuation cues are visible in the saved request rather than invented as
  conversation messages.
- **Execution** shows recorded runs, timing, errors, queues, jobs, saved arguments
  and complete results. Expand Recorded job state for resource/dependency, external
  job and continuation metadata. Delegated private workers can be opened from their parent.
  The current self-directed session also shows its stored next wake and rest
  choice. Source links respect normal account and locked-chat access.
- **Saved request** reuses the normal context inspector's rendering of the actual
  request, including identity, memories, runtime observations, tool definitions,
  model controls and native reasoning fields. It identifies the run and request
  number when those were recorded.

Live refresh performs authenticated read requests while the inspector is open.
Turn it off to hold the view still; Refresh sessions reloads the list manually.
Opening a job's saved result does not deliver it to Clara or resume a continuation.

## Historical limits

Only the latest actual model request is retained for each session. It belongs to
the displayed run/request, not every generation in the transcript. Older request
bodies are unavailable. No request is reconstructed, and inspection does not
create one. Editing/deleting history may have invalidated a prior snapshot.

Detailed live activity and context-usage events are held in existing bounded
runtime buffers. They can disappear after a restart or age out. Run status and
creation/update times remain useful even when finer timing is unavailable. A
stored running record without a live handle is labelled as such. Waiting for the
first token cannot always distinguish a backend queue from prefill; the inspector
states that uncertainty rather than labelling it generation. Without a current
request snapshot the admission/first-token boundary is unknown; observed current
tokens still identify generation even if snapshot capture failed.

Unreadable records and missing sources/results are reported without repair or
replacement. An archived session does not inherit the current session's schedule.
The inspector does not assign scores to the quality or meaning of her thinking.

## Boundaries

Go conversations selects the stored inspection views from existing Markdown and runtime records.
Core applies browser authorization and current unlock grants, adds live activity, and reads transient request snapshots. It does not
initialize/recover sessions, repair job files, execute tools, call a model, mark
results delivered, change scheduling, or provide editing or continuation controls. The separate
master switch controls whether new private and autonomy runs may start.
Her sessions remain outside ordinary chat lists, search and synchronization.
SOUL modules, prompts, permissions and session ownership are unchanged.

Dedicated GET endpoints live below `/api/subconscious/sessions`: the list,
`/{id}` detail, `/{id}/context`, `/{id}/jobs/{jobId}` and
`/{id}/results/{resultId}`. Detail access accepts only eligible private roots or
workers descended from them. Results must belong to the selected session.
Responses use `Cache-Control: no-store`; private browser query data is discarded
when its inspector views are unmounted. There is no inspection stream or generic
cross-account file endpoint.

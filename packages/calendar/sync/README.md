# Calendar synchronization

This subpackage owns calendar-sync validation, content hashes, link records,
conflict/deletion decisions, pending writes, and recovery. Agenda supplies its
existing event engine, preserving one local writer, revisions, deletion receipts,
and the automation outbox. Native Core owns MCP calls, timers, cancellation, and API
status. It performs remote calls between native operations, outside store locks.

The `calendar-sync` agenda domain validates configuration, discovers work from a
complete remote and strict local snapshot, reconciles one event, and acknowledges
remote results. The normal calendar configuration loader is reused. Equivalent
numeric interval strings normalize to numbers.

Existing `~/.clara/shared/calendar-sync/<calendar-hash>/<uid-hash>.json` files keep
their ordinary JSON format and private permissions. The existing `pending` value
retains the desired payload before an outbound effect. A current snapshot that
confirms the complete desired series acknowledges it without repeating the write;
partial series still resume. Conditional remote versions and local revisions
protect concurrent edits. Missing records without deletion receipts cannot
justify remote deletion.

Filesystem operations use storage. Observed directory identities and filenames
are retained by the existing Core agenda checkpoint across owner replacement. Missing or replaced
storage reports a repair error; healthy unrelated links continue. A fresh missing
sync directory is valid. Each existing calendar directory is flushed once while
loading a pass, confirming visible publications after interruption. Per-event
requests read only their own link rather than rescanning the full inventory.
The bridge carries scoped file guards and one outbound payload, with no record
cache, additional journal, database, service, executable, or configuration path.

`testdata/predecessor.json` captures ten TypeScript scenarios at `f7c316bf`, with
exact local records, sync bytes, remote versions, and ordered remote calls.
The lost-receipt case records the predecessor's redundant confirmed write; the
native test explicitly checks the correction while comparing local results and
remote calendar meaning. Other fixtures compare exact outputs.

Tests exercise the real event owner, temporary files, file/directory-flush faults,
concurrent local edits during import, missing local records, configuration, real
native-worker interruption, lost replies, malformed acknowledgements, damaged and
replaced storage, recurring-series recovery, cancellation, and the native MCP/lifecycle
service. Build and check through the existing calendar and agenda commands.

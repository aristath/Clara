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
The existing agenda checkpoint carries scoped file guards and one outbound
payload, without another record cache, journal or service.

Current native checks cover lost replies, publication repair, local revision
conflicts, incomplete snapshots and confirmed remote writes. Controlled Core
integration checks exercise native MCP calls, cancellation and owner replacement.

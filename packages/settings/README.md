# Settings

The Go application owns device configuration and profile preferences through this
package: parsing, defaults, normalization, validation, merging, saving and
publication outcomes. Its HTTP handlers also coordinate applying published
settings to the existing live execution/resource consumers.

Device settings stay in `shared/settings.json`; profile preferences stay in
`users/<id>/settings.json`. Filesystem mechanics use [storage](../storage). Device
records retain private permissions and real-directory policy. Preference writes
preserve existing permissions and authorized symlink targets. Unknown fields
survive edits without entering the normalized public view.

`defaults.json` holds canonical defaults and `fields.json` describes persisted
record fields. Browser helpers retain their actual rendering/defaults role;
checks compare their defaults with the native owner.

`Owner` orders whole saves per record, retains known-record/directory observations
and prepares immutable publication plans. A lost reply confirms the intended
visible result rather than replaying it over newer configuration. Private callers
retain opaque plans across connection or owner replacement. Public editor plans
are mirrored before publication, together with their pending live reconciliation.
Public observations are mirrored before acknowledgement; unavailable
known records cannot become fresh defaults. Healthy records remain independent.

An unpublished failure preserves the previous record. A published save whose
final flush fails reports that the settings were applied, permits live
reconciliation, and retains a read/flush-only durability confirmation. Repair
completes that confirmation without rewriting a newer save. Conflicting external
edits remain intact. Explicit raw-record replacement can repair malformed data.

`UpdateDevice` performs an operator edit against the latest raw record in the
same queue. `.bin/clara-configure songya [store]` and
`.bin/clara-configure calendar-sync /absolute/path/to/python` use the running Go
owner, or claim the application directory for an offline edit. An uncertain
online reply never starts another writer. A surviving execution host must hand
back its retained state before an offline edit is allowed. These commands preserve
unrelated settings and MCP fields; restart Clara to load the edited integration.

Run `npm run settings:check` for native race tests and vet. The application links
this package directly. Predecessor fixtures cover 1,341 parsing, normalization and
validation cases and six persisted-output sequences. Recovery checks also cover
publication failures, replay, directory replacement, profile isolation, unknown
fields, symlinks, permissions, special numbers and queued operator edits.

# Settings

Go owns device configuration and profile preferences: record parsing, defaults,
normalization, validation, merging, saving and publication outcomes. Core retains
HTTP handling, request context and applying published settings to live consumers.
The existing synchronous device API and asynchronous preference API remain.

Device settings stay in `shared/settings.json`; each profile's preferences stay
in `users/<id>/settings.json`. There are no new record wrappers, histories,
backups or persistent indexes. All filesystem mechanics use `../storage`.
Device records retain private modes and real-directory policy. Preference writes
retain existing permissions and authorized symlink targets while becoming atomic.
Unknown fields survive edits without entering the normalized public projection;
explicitly retired memory prompts still disappear on an explicit settings save.

`defaults.json` contains canonical server defaults and `fields.json` describes
partial persisted-record types. API validation and domain operations live in Go.
Browser helpers remain available; an integration test compares their defaults
against the native owner to prevent drift.

The newline-delimited `.bin/settings` process uses Core's existing supervised
bridge. A prepared save carries its original snapshot and directory identity.
Retry after worker interruption confirms a visible result rather than replaying
it into newer configuration. Core retains observed record/directory state across
native worker restarts; outages cannot become fresh defaults or replacement trees.
A genuinely new, previously unobserved missing record still uses the existing
defaults. Readable records remain independent of damaged unrelated records.

An unpublished failure preserves the previous file. An applied save whose final
flush failed reports that publication occurred, allows Core to reconcile visible
settings, and retries durability confirmation without rewriting the record.
Accepted asynchronous saves survive transport interruption and complete their
caller continuation, including runtime reconciliation. Conflicting external edits
are preserved and reported rather than overwritten. An explicit canonical record
replacement can repair malformed configuration.

Build with `npm run settings:build`; check with `npm run settings:check`.
Predecessor fixtures capture 1,341 TypeScript parsing/normalization/validation
cases and six sequences of complete persisted outputs. Native and integration
tests also exercise publication failures, replay, storage replacement, profile
isolation, unknown fields, symlinks, permissions and non-finite number transport.

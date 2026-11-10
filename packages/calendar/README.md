# Calendar

Go calendar calculations: structured dates, IANA time zones,
calendar/elapsed durations, recurrence filters, native additions/exclusions and
occurrence exceptions, ordered paging, and next/previous occurrences. The calculation package uses shared storage for configuration reads; event persistence remains in the store subpackage. The package embeds Go's time-zone
data and uses `github.com/teambition/rrule-go` for recurrence iteration.

From this directory:

```sh
go test -race ./...
go vet ./...
go build -o calendar ./cmd/calendar
```

The Go API exposes `NormalizeEvent`, `Occurrences`, and `Adjacent`. `Occurrences`
accepts a context, events, epoch-millisecond range bounds, a page limit and an
optional cursor. It returns concrete occurrences, a continuation cursor and
warnings for damaged input records. Inputs are not mutated. Storage belongs to the separate `store` subpackage; notification delivery stays in Clara.

`EvaluateObject` is the shared adapter for native store map requests. It loads
configuration and encodes the request before invoking the owner's suspension
callback, then uses the same normalization and byte safeguards as `EvaluateJSON`.

The executable accepts one config-file argument and one JSON request on stdin:

```sh
printf '%s' '{"operation":"dates","dates":[{"year":2026,"month":11,"day":1,"hour":9,"timeZone":"Europe/Athens"}]}' | ./calendar ../../data/calendar.json
```

Supported operations are `normalizeEvent`, `normalizeDate`, `dates`, `bounds`,
`durationBetween`, `query`, and `adjacent`. Results are JSON on stdout; failures
are JSON errors on stderr with a nonzero exit status. `query` uses the configured
page size when its limit is omitted. The CLI uses the config’s `timeZone` for all
schedules and converts explicit input zones/offsets. It accepts common date
strings and numeric strings in date parts, and returns canonical date parts.
All configuration is file based.

See [calculation behavior and Clara integration](../../docs/calendar-engine.md)
for time-zone policies, duration semantics, cursor identities and safeguards.

## Event storage

`github.com/aristath/go-calendar/store` owns event CRUD, Unicode keyword search,
revisions, ID allocation, deletion timestamps and the durable automation outbox.
Its `Engine` accepts JSON-shaped requests through `Run` or `Dispatch`. Clara's
[`agenda` package](../agenda/agenda.go) composes this engine with the todo owner
and combined calendar queries inside the Go Core application. Remaining Node
store consumers use the private Core socket with `domain: "events"`, `"todos"`
or `"calendar"`; no second store worker is started. `npm run calendar:build`
builds the separate `.bin/calendar` calculation executable. Go supervises each
calculation so cancellation cannot terminate the store owner.

The file layout remains `items/<shard>/<id>.json`, `state.json`, `initialized`,
`operations/`, `deleted/` and `outbox/`. Mutations first reserve IDs and publish a
complete redo operation, then apply records and automation events. Interrupted
publication is replayed on reopening. Damaged records remain on disk and produce
partial-query warnings; sync requires a fresh, complete snapshot before it may
infer deletions. Independent handles retain independent three-second query caches.

Requests specify `directory`, `op`, and a `calendarConfig` filename for event
normalization. Clara supplies its handle identity; Go samples the live clock when
applying mutations. Tests may supply an explicit clock value. No new config
file, environment setting, service, storage format or migration is required.
Event-only and combined occurrence queries share the agenda coordinator and
use the separate cancellable calculation process.

`store/testdata/predecessor.json` records 69 results from the TypeScript
implementation at `45fe1348`; native tests compare those results with generated
UUIDs normalized. Native fault and concurrency tests cover recovery, atomic
publication, secure file access, strict snapshots and revision checks across
normalization. Clara integration tests cover routes, tools, sync and occurrences.

## Calendar synchronization

The [sync subpackage](sync/README.md) owns two-way reconciliation and the existing
calendar-sync link files. Agenda composes it with the same event engine; Core
owns MCP transport, application timers, cancellation, and status presentation
in its native calendar synchronization service.

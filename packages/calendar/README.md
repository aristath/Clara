# Calendar

Independent Go calendar calculations: structured dates, IANA time zones,
calendar/elapsed durations, recurrence filters, native additions/exclusions and
occurrence exceptions, ordered paging, and next/previous occurrences. No Clara
storage or application dependency is required. The package embeds Go's time-zone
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
warnings for damaged input records. Inputs are not mutated. No storage or
notification delivery happens here.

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

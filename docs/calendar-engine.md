# Calendar engine

The independent Go package in `packages/calendar` owns date validation, zoned
wall-time conversion, calendar durations, recurrence, and occurrence queries.
Its `store` subpackage owns event files, CRUD, revisions, deletion timestamps
and the durable mutation outbox. Clara owns task dependencies and completion,
automation execution, authorization, and notification delivery.

| Capability                                                      | Consumers                                    | Verification                                     |
| --------------------------------------------------------------- | -------------------------------------------- | ------------------------------------------------ |
| Complete dates, date-only values, zones and DST                 | Events, todos, time automations, context     | Go date tests and consumer integration tests     |
| Yearless birthdays                                              | Events and calendar editor                   | Leap-day and yearly expansion tests              |
| All frequencies, intervals and recurrence filters               | All three scheduling editors and tools       | Go rule tests and editor interaction tests       |
| Count, until, indefinite rules                                  | All scheduling consumers                     | Ending-condition tests                           |
| Calendar durations and overlapping events                       | Events and calendar queries                  | DST, month-boundary and range tests              |
| Inclusion unions, additional/excluded dates and exclusion rules | Native event series editor and tools         | Exception tests                                  |
| Move/cancel one occurrence                                      | Events, calendar, automation projection      | Whole-series versus occurrence integration tests |
| Next repeating task from previous due date                      | Todo completion                              | Successor, count, dependency and duplicate tests |
| Previous/next scheduled instant                                 | Time automations                             | Scheduler integration tests                      |
| Ordered bounded pages, cancellation                             | Event tools, calendar, context and scheduler | Dense-series and process cancellation tests      |

[Calendar sync through Evolution](calendar-sync.md) uses the Go package's
`sync` subpackage for reconciliation and durable sync links through agenda.
Core retains MCP communication and timers. The package also provides iCalendar
wire-format conversion. Provider identifiers do not control native recurrence.

The implementation uses the established
[rrule-go](https://github.com/teambition/rrule-go) recurrence iterator. Its source
requires explicit handling of second precision, the default 290-year horizon,
and recurrence sets with multiple inclusion/exclusion rules. Library behavior
is verified by package tests; it does not define Clara's product semantics.

## Calculation rules

Clara uses one application timezone from `data/calendar.json` (`timeZone`, shipped
as `Europe/Athens`) for events, todo due dates, time automations and calendar
range queries. Editors do not have per-item timezone settings. Inputs may omit
the zone; explicit input zones/offsets are converted to the configured zone.
Date-only values retain their calendar date. The standalone Go library uses UTC
when called directly without a zone; the CLI supplies the application setting.

Inputs accept date parts, numeric strings in date parts, ISO timestamps with
optional offsets, `YYYY-MM-DD HH:mm`, day-first slash/dotted dates, and English
month names. Outputs use canonical date parts. Extra fields are ignored.
Uninterpretable stored dates produce warnings without hiding healthy calendar
entries. Concrete clock times in a DST gap shift forward; generated recurrence
dates in a gap are omitted and do not consume `count`. An ambiguous fall-back
time resolves to its earlier instant. Exclusions and cancellations consume their
original scheduled slot; additional dates are outside the count.

Recurrence filters select occurrences from the anchor onwards. `until` is an
inclusive local date/time; an anchor's milliseconds still apply. Yearless annual
birthdays retain only their known month/day and skip invalid leap-day years.
The structured rule uses JSCalendar field names, with Gregorian/omit support;
it is not an implementation of the complete JSCalendar standard.

Durations normalize to whole-second ISO 8601 values; spellings such as `90m` or
`1h30m` are also accepted. Subsecond differences between editor dates are rounded
to seconds rather than rejected. Year/month/week/day parts use calendar
arithmetic in the event's zone; hour/minute/second parts use elapsed time. Thus
`P1D` and `PT24H` differ across DST. Weeks may be combined with other components.
A zero-duration timed event is an instant; a zero-duration all-day event spans
one calendar day. Bounds are exclusive at the end. The preview endpoint also
returns an inclusive all-day `displayEndAt` for the editor.

Concrete input years are 1–9999. Computed exclusive ends may cross year 9999;
timestamp overflow is checked against JavaScript Date's representable range.
There is no five-year query restriction, 290-year duration lookback, recurrence
search-attempt limit, or fixed calculation timeout. Native `bySecond: [60]`
uses second 59 on this clock, following
[RFC 5545 section 3.3.5](https://www.rfc-editor.org/rfc/rfc5545.html#section-3.3.5),
because [Go time does not represent leap seconds](https://pkg.go.dev/time).

## Integration and resource safeguards

Build `.bin/calendar` and `.bin/agenda` with `npm run calendar:build`. The
calculation executable reads one JSON request from stdin and writes one JSON
result to stdout. It receives the config filename as its only argument.
TypeScript uses it for standalone date calculations; the agenda owner uses it
for combined calendar projection. Aborting a request kills only its calculation
process, leaving the owning stores running.

Core uses one persistent `.bin/agenda` process through
`scripts/go-store-worker.mjs`. It owns the event and todo engines and combines
their snapshots into the calendar view. Event-only occurrence queries and the
combined view share native range handling, paging and cancellation. Requests select `domain: "events"`,
`"todos"` or `"calendar"`. Synchronous reads and asynchronous mutations retain
the existing application interface, file layouts and redo recovery. No separate
service or fallback engine is needed. The `calendar-sync` domain reconciles
strict event snapshots through that same writer; Core performs remote MCP calls
between native operations without holding event-store locks.

`data/calendar.json` configures the application timezone, request/reply byte
safeguards and the default page size. The shipped safeguards allow 256 MiB requests and 128 MiB replies; the
1,000-row default is a page size, not a total-result limit. Large occurrence
pages also stop at the reply-byte safeguard and return a continuation cursor.
A single occurrence exceeding that safeguard fails explicitly. Other oversized
operations fail with a concrete error. No environment variables configure the
package.

Queries merge lazy per-series iterators and retain one pending occurrence per
series plus the current page. Uncounted rules seek near the requested period;
simple UTC counted intervals can seek while retaining their lifetime count.
Filtered or zoned counted rules may need to scan their history to preserve exact
count semantics. These calculations run outside Node's event loop. The upstream
iterator cannot interrupt an internal search step, so process cancellation is
also enforced at the TypeScript boundary.

Calendar events and dated todos share one bounded stream. Cursors order by start
instant, source kind, source ID, and original occurrence instant. Todos are not
repeated on later pages. Requests without a range page stored anchors; requests
with a range expand recurrence.
Moved occurrences retain that original identity, including when several are
moved to the same time. Read queries report malformed records as warnings while
returning healthy neighbors. Writes normalize understood representations and
reject dates/rules that cannot be interpreted.

Calendar, todo, and automation editors share structured recurrence controls.
Calendar editing also supports inclusion-rule unions, additions, exclusions,
exclusion rules, native
occurrence changes, yearless birthdays, calendar durations, date-range browsing,
and subsequent result pages. Calendar reminder preferences remain event metadata;
actual notification delivery belongs to automations.

The library was selected for its lazy recurrence iterator. Its convenience
`All`/`Between` methods materialize results and are not used. The
[golang-ical project](https://github.com/arran4/golang-ical) parses/serializes
calendar files and explicitly does not expand recurrence, so adding it would
not replace the calculation dependency.

## Implementation and verification map

- [Go behavior tests](../packages/calendar/engine_test.go) cover recurrence,
  boundaries, zones, durations, exceptions, paging and cancellation;
  [CLI tests](../packages/calendar/cmd/calendar/main_test.go) exercise file config
  and request/reply failures.
- [Native event storage tests](../packages/calendar/store/files_test.go) cover
  interrupted publication, replay, deletion timestamps, secure files and strict
  snapshots. [Predecessor fixtures](../packages/calendar/store/predecessor_test.go)
  compare TypeScript results; concurrency tests verify revision rechecks.
- [Agenda coordinator tests](../packages/agenda/coordinator_test.go) cover shared
  ownership, mixed paging, source recovery and cancellation during active
  calculation while reads and edits continue. Projection is tested directly in Go.
  `npm run calendar:check` checks calendar, agenda and shared storage.
- [Event integration](../src/lib/server/events/store.test.ts),
  [todo successors](../src/lib/server/todos/store.test.ts), and
  [automation scheduling](../packages/agenda/schedule_predecessor_test.go) verify
  their respective consumers. [Context](../src/lib/server/events/context.ts)
  requests bounded previous/next pages from the same engine.
- [Shared recurrence editor](../apps/clara-ui/templates/components/calendar-editors.html)
  serves calendar, todo and automation forms;
  [interaction tests](../apps/clara-ui/scripts/check-calendar.mjs)
  verify advanced settings survive edits.
- [Calendar browser tests](../apps/clara-ui/scripts/check-calendar.mjs) exercise real HTTP/UI
  creation, series editing, yearless birthdays, native date lists, moved,
  restored and cancelled occurrences with a browser zone different from the
  server's. [Todo browser tests](../apps/clara-ui/scripts/check-todos.mjs) cover the native task
  editor and recurrence workflow.

# Calendar sync through Evolution

Clara synchronizes selected Evolution calendars in both directions. Evolution
continues to own Google authentication, its cache, and communication with Google.
There is no second Google account or direct Google API connector in Clara.

The [Go calendar sync package](../packages/calendar/sync/README.md) owns
configuration validation, comparison, conflicts, sync links and recovery through
the existing agenda process. Core retains MCP calls, timers, cancellation,
and API status. Local changes use the existing event writer and automation outbox.

`data/calendar.json` selects the MCP server, calendar UIDs, default destination,
and polling interval. It currently selects **ARIS STATHOPOULOS** only. The interval
is configurable (`sync.intervalMs`, currently 60000). An empty `sync.calendars`
list disables sync. Changing configuration takes effect on the next pass.

New Clara events go to the default selected calendar. The event editor can select
another configured calendar when creating an event. Imported and exported events
retain their calendar association. Removing a calendar from configuration stops
syncing it and preserves its local events and links.

## Evolution setup

The original EDS MCP reader expands a date window, and its updater only changes
summary and description. `scripts/evolution-calendar-mcp.py` runs that same server
with two additional tools: `calendar_sync_snapshot` and `calendar_sync_write`.
They read complete masters and detached exceptions, and conditionally replace or
delete a series using its UID and last observed version. Writes suppress iTIP
messages; syncing an event does not send meeting invitations.

The same wrapper loads `scripts/evolution_mail.py` for live mail reads. Existing
mail tools and folder resources use IMAP over verified TLS, with OAuth tokens
provided and refreshed by EDS, including accounts added in GNOME Online Accounts.
Listing, searching, reading messages, and downloading attachments do not depend
on Evolution's SQLite cache or the Evolution desktop application. Mailboxes are
opened read-only and messages fetched with `BODY.PEEK`, preserving read flags.
Provider failures are returned as MCP errors, never empty search results.
The upstream send, move, delete, and flag-changing tools still require its
Evolution automation bridge; this mail reader does not change those operations.

On the Clara host, configure its existing Evolution MCP entry once, using the
Python interpreter from the installed EDS integration:

```sh
node scripts/configure-calendar-sync.mjs /var/home/aristath/.local/share/clara/integrations/eds-mcp/.venv/bin/python
```

This edits `~/.clara/shared/settings.json` atomically. It preserves the existing
Flatpak host-launch arguments, if present, and points the executable at the wrapper
in the deployed repository. Restart Clara to load the tools. No environment-based
application settings are introduced. Both files must remain accessible on the
host where Evolution runs.

The wrapper requires the existing `eds_mcp`, PyGObject, EDataServer, ECal and
ICalGLib installation. A disconnected provider produces a visible sync error and
is retried; cached data alone is not treated as a successful provider sync.
Evolution may require its Login keyring to be unlocked to use saved Google
credentials. Unlock it on the Evolution host; passwords are never stored in
Clara calendar configuration.

## Changes, conflicts and recovery

- A pass reads complete inventories. Failed or unreadable inventories never imply
  deletion. A failure for one event is reported without discarding other events.
- Both sides support create, edit and delete. Recurrence rules, additional and
  excluded dates, moved occurrences and cancelled occurrences are included.
- If both copies changed, the most recently edited version wins. Evolution's
  `LAST-MODIFIED` supplies the remote edit time, with `DTSTAMP`/`CREATED` as fallbacks.
  Remote APIs do not provide a timestamp for a missing event: a remote deletion is
  dated when first observed. Clara deletions retain their actual timestamp.
- Stable UIDs, per-event durable state and saved write intentions make retries
  repeatable. A restart after a partly written series finishes that write;
  concurrent edits outside that intention are reconciled by modification time.
  A fresh snapshot confirming a complete write acknowledges it without writing it
  again; partial recurring-series writes still resume.
- The local event store checks revisions before applying an imported update or
  deletion. Local edits made during a remote write remain pending for the next pass.
- Read-only calendars can be imported. Unsendable local changes remain local and
  produce an error. They are not silently discarded.
- There is no matching by title or date. Independently created events are distinct,
  even if they look alike. A first sync imports the selected calendar and exports
  existing unlinked Clara events to the default destination.

Sync links and saved iCalendar templates live under
`~/.clara/shared/calendar-sync/`, one atomic JSON file per event. The existing
automation outbox remains independent. Imported changes use ordinary event-store
mutations and therefore reach calendar automation rules. Damaged or observed
missing links report repair diagnostics while healthy links continue. An unavailable
observed directory cannot become a fresh empty sync inventory. A missing local
record without a deletion receipt is unavailable, rather than permission to delete
its remote counterpart. Visible state publications are directory-flushed before
reuse after interruption.

## Calendar fidelity and display

The Go calendar package uses `go-ical` to parse and write iCalendar, and its
existing `rrule-go` scheduling implementation. Unedited provider properties,
attendees, organizer information, alarm components and custom fields are retained
in the original templates. Clara's location and reminder fields map to iCalendar
properties and relative display alarms. Simple reminders are editable; additional
provider alarms are retained. Attendee and organizer metadata are also writable.

Imported recurring series keep their source timezone internally. Converting only
an anchor would change weekday filters, ending conditions and DST behavior.
Occurrences display in the app timezone. A foreign-zone imported series has a
read-only timezone explanation in the editor; there is no per-event timezone
setting to configure.

Yearless birthdays use an iCalendar anchor year of 2000 with `X-CLARA-YEARLESS`;
Clara does not treat this as a known birth year. Month/year calendar durations use
`X-CLARA-DURATION` while supplying a standard concrete end time. Other clients
need not interpret these Clara extensions, and may display those duration types
differently. Provider support for extensions is outside Clara's control.

Unsupported imported representations, such as `RECURRENCE-ID;RANGE=THISANDFUTURE`
produce a visible per-event error. They remain untouched
in Evolution; Clara does not flatten them into an arbitrary occurrence window or
claim they synced successfully.

## Status and verification

The Calendar screen shows selected calendars, the last successful pass, failures,
and **Sync calendars**. `GET /api/calendar/sync` returns the same status;
`POST /api/calendar/sync` runs a serialized pass. Background and manual passes
share the same lock.

Automated tests cover both directions, deletion, conflicts, read-only calendars,
failed inventories, interrupted writes, edits during writes, recurrence and
preservation of iCalendar fields. On an Evolution host, this test creates and
removes an isolated local test calendar:

```sh
/var/home/aristath/.local/share/clara/integrations/eds-mcp/.venv/bin/python scripts/test-evolution-calendar.py
```

It exercises create, update, moved occurrences, restoring an occurrence and delete
against the real EDS service without changing an existing calendar. To run the same
check against a selected Google calendar, append `--calendar <Evolution UID>`; it
creates and removes only its own temporary test series. Assertions compare actual
occurrences because Google can retain a nominal detached record after restoration.

Run the mail reader's isolated regression tests with the same Python environment:

```sh
/var/home/aristath/.local/share/clara/integrations/eds-mcp/.venv/bin/python scripts/test-evolution-mail.py
```

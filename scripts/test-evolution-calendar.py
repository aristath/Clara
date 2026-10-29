#!/usr/bin/env python3
"""Exercise the real EDS bridge. Default: a disposable local test calendar."""

import argparse
import asyncio
import json
import runpy
import threading
import uuid
from datetime import UTC, datetime
from pathlib import Path

from eds_mcp.calendar import EDataServer, GLib, ICalGLib

parser = argparse.ArgumentParser(description=__doc__)
parser.add_argument(
    "--calendar", help="Test in an existing calendar; removes only its own test series"
)
args = parser.parse_args()
loop = GLib.MainLoop()
threading.Thread(target=loop.run, daemon=True).start()
bridge = runpy.run_path(
    str(Path(__file__).with_name("evolution-calendar-mcp.py")), run_name="verify"
)
registry = EDataServer.SourceRegistry.new_sync(None)
source = None
if args.calendar:
    calendar = args.calendar
else:
    source = EDataServer.Source.new(None, None)
    source.set_display_name("Clara isolated sync test")
    source.set_parent("local-stub")
    source.get_extension(EDataServer.SOURCE_EXTENSION_CALENDAR).set_backend_name("local")
    registry.commit_source_sync(source, None)
    calendar = source.get_uid()
uid = "clara-sync-test-" + uuid.uuid4().hex


async def write(version, components):
    return json.loads(await bridge["calendar_sync_write"](calendar, uid, version, components))


def master_from(result):
    return next(
        value
        for value in result["components"]
        if not ICalGLib.Component.new_from_string(value).get_first_property(
            ICalGLib.PropertyKind.RECURRENCEID_PROPERTY
        )
    )


async def main():
    master = (
        "BEGIN:VEVENT\r\n"
        f"UID:{uid}\r\n"
        "SUMMARY:Clara temporary sync test\r\n"
        "DTSTART:20991101T100000Z\r\n"
        "DTEND:20991101T110000Z\r\n"
        "RRULE:FREQ=DAILY;COUNT=3\r\n"
        "DTSTAMP:20261029T100000Z\r\n"
        "END:VEVENT\r\n"
    )
    exception = (
        "BEGIN:VEVENT\r\n"
        f"UID:{uid}\r\n"
        "RECURRENCE-ID:20991102T100000Z\r\n"
        "SUMMARY:Clara temporary moved occurrence\r\n"
        "DTSTART:20991102T120000Z\r\n"
        "DTEND:20991102T130000Z\r\n"
        "DTSTAMP:20261029T100000Z\r\n"
        "END:VEVENT\r\n"
    )
    print("Create series and moved occurrence", flush=True)
    created = await write(None, [master, exception])
    assert len(created["components"]) == 2, created
    print("Edit series", flush=True)
    updated = []
    for value in created["components"]:
        comp = ICalGLib.Component.new_from_string(value)
        if not bridge["recurrence_id"](comp):
            comp.set_summary("Clara temporary updated test")
        updated.append(comp.as_ical_string())
    changed = await write(created["version"], updated)
    print("Restore occurrence", flush=True)
    restored = await write(changed["version"], [master_from(changed)])
    assert "EXDATE" not in master_from(restored), restored
    # Google may keep a nominal detached record after restoration. Verify
    # the actual user-visible occurrences rather than its storage layout.
    occurrences = []

    def epoch(value):
        zone = value.get_timezone()
        return value.as_timet_with_zone(zone) if zone else value.as_timet()

    def collect(comp, start, end, _data, _cancel):
        occurrences.append((epoch(start), epoch(end), comp.get_summary()))
        return True

    def stamp(day, hour):
        return int(datetime(2099, 11, day, hour, tzinfo=UTC).timestamp())

    client = bridge["client_for"](calendar)
    client.generate_instances_for_uid_sync(uid, stamp(1, 0), stamp(4, 0), None, collect, None)
    assert sorted(occurrences) == [
        (stamp(day, 10), stamp(day, 11), "Clara temporary updated test") for day in (1, 2, 3)
    ], occurrences
    print("Delete series", flush=True)
    deleted = await write(restored["version"], [])
    assert deleted["version"] is None, deleted
    print("Create, edit, move, restore and delete passed", flush=True)


try:
    asyncio.run(main())
finally:
    try:
        client = bridge["client_for"](calendar)
        existing = bridge["series"](client, uid).get(uid)
        if existing:
            asyncio.run(write(bridge["digest"](existing), []))
        if source:
            registry.ref_source(calendar).remove_sync(None)
        print("Test data removed", flush=True)
    finally:
        loop.quit()

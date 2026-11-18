#!/usr/bin/env python3
"""Run EDS MCP with live mail access and lossless calendar sync operations."""

import asyncio
import hashlib
import json
import threading
from contextlib import suppress

import eds_mcp.server as eds_server
from eds_mcp.calendar import ECal, EDataServer, GLib, ICalGLib
from eds_mcp.server import mcp
from evolution_mail import install_mail
from gi.repository import Gio

install_mail(eds_server)


def client_for(uid, cancellable=None):
    registry = EDataServer.SourceRegistry.new_sync(cancellable)
    source = registry.ref_source(uid)
    if (
        not source
        or not source.get_enabled()
        or not source.has_extension(EDataServer.SOURCE_EXTENSION_CALENDAR)
    ):
        raise ValueError("Selected Evolution calendar is unavailable")
    # Wait for ECal to publish its connection status before checking it.
    # The no-wait API can return before the initial CONNECTED notification.
    client = ECal.Client.connect_sync(source, ECal.ClientSourceType.EVENTS, 30, cancellable)
    if not client.is_online():
        raise RuntimeError("Evolution calendar is offline; sync will retry")
    backend = source.get_extension(EDataServer.SOURCE_EXTENSION_CALENDAR).get_backend_name()
    if (
        backend != "local"
        and source.get_connection_status() != EDataServer.SourceConnectionStatus.CONNECTED
    ):
        raise RuntimeError(
            "Evolution has not connected this calendar to its provider; sync will retry"
        )
    return client


def series(client, uid=None, cancellable=None):
    success, components = client.get_object_list_sync(
        "#t" if uid is None else f"(uid? {json.dumps(uid, ensure_ascii=False)})", cancellable
    )
    if not success:
        raise RuntimeError("Evolution did not return a complete calendar")
    result = {}
    for component in components:
        result.setdefault(component.get_uid(), []).append(component.as_ical_string())
    return {uid: sorted(values) for uid, values in result.items()}


def digest(values):
    return hashlib.sha256(json.dumps(sorted(values), separators=(",", ":")).encode()).hexdigest()


def recurrence_id(comp):
    prop = comp.get_first_property(ICalGLib.PropertyKind.RECURRENCEID_PROPERTY)
    return prop.get_value_as_string() if prop else None


def update_transport_version(client, uid, comp, cancellable):
    # Removing an override changes Google's ETag. Carry the fresh transport
    # revision into the next write, while keeping the requested event content.
    values = series(client, uid, cancellable).get(uid, [])
    current = [ICalGLib.Component.new_from_string(value) for value in values]
    base = next((value for value in current if recurrence_id(value) == recurrence_id(comp)), None)
    if base is None:
        base = next((value for value in current if recurrence_id(value) is None), None)
    names = {"X-EVOLUTION-CALDAV-ETAG", "X-EVOLUTION-CALDAV-HREF"}

    def transport_properties(component):
        result = []
        prop = component.get_first_property(ICalGLib.PropertyKind.X_PROPERTY)
        while prop:
            if prop.get_x_name() in names:
                result.append(prop)
            prop = component.get_next_property(ICalGLib.PropertyKind.X_PROPERTY)
        return result

    for prop in transport_properties(comp):
        comp.remove_property(prop)
    if base:
        comp.set_sequence(max(comp.get_sequence(), base.get_sequence() + 1))
        for prop in transport_properties(base):
            comp.add_property(prop.clone())


async def run_cancellable(operation):
    cancellable = Gio.Cancellable()
    task = asyncio.create_task(asyncio.to_thread(operation, cancellable))
    try:
        return await asyncio.shield(task)
    except asyncio.CancelledError:
        cancellable.cancel()
        # The worker must stop before its caller can retry or clean up.
        with suppress(Exception):
            await task
        raise


@mcp.tool(structured_output=False)
async def calendar_sync_snapshot(calendar_uid: str) -> str:
    """Read complete event series, including recurrence exceptions, for sync. No date window."""

    def run(cancellable):
        client = client_for(calendar_uid, cancellable)
        # Refresh requests backend reconciliation. EDS remains the owner of its
        # durable cache and pending Google writes; never read its files directly.
        if client.check_refresh_supported():
            client.refresh_sync(cancellable)
        events = series(client, cancellable=cancellable)
        return json.dumps(
            {
                "writable": not client.is_readonly(),
                "events": [
                    {"uid": uid, "version": digest(values), "components": values}
                    for uid, values in events.items()
                ],
            },
            separators=(",", ":"),
        )

    return await run_cancellable(run)


@mcp.tool(structured_output=False)
async def calendar_sync_write(
    calendar_uid: str, event_uid: str, expected_version: str | None, components: list[str]
) -> str:
    """Conditionally replace or delete one full series. Never sends invitations."""

    def run(cancellable):
        client = client_for(calendar_uid, cancellable)
        if client.is_readonly():
            raise ValueError("Selected Evolution calendar is read-only")
        existing = series(client, event_uid, cancellable).get(event_uid)
        current = digest(existing) if existing is not None else None
        if current != expected_version:
            raise RuntimeError("Calendar event changed during sync; retry with a new snapshot")
        parsed = []
        for value in components:
            comp = ICalGLib.Component.new_from_string(value)
            if (
                not comp
                or comp.isa() != ICalGLib.ComponentKind.VEVENT_COMPONENT
                or comp.get_uid() != event_uid
            ):
                raise ValueError("Sync components must be VEVENTs with the requested UID")
            parsed.append(comp)
        flags = ECal.OperationFlags.DISABLE_ITIP_MESSAGE | ECal.OperationFlags.CONFLICT_FAIL
        if not parsed:
            if existing is not None and not client.remove_object_sync(
                event_uid, None, ECal.ObjModType.ALL, flags, cancellable
            ):
                raise RuntimeError("Evolution could not delete the event")
        elif existing is None:
            masters = [
                c
                for c in parsed
                if not c.get_first_property(ICalGLib.PropertyKind.RECURRENCEID_PROPERTY)
            ]
            if len(masters) != 1:
                raise ValueError("A new series must have exactly one master")
            success, uid = client.create_object_sync(masters[0], flags, cancellable)
            if not success or uid != event_uid:
                raise RuntimeError("Evolution did not preserve the event UID")
            for comp in parsed:
                if comp not in masters:
                    update_transport_version(client, event_uid, comp, cancellable)
                    if not client.modify_object_sync(
                        comp, ECal.ObjModType.THIS, flags, cancellable
                    ):
                        raise RuntimeError("Evolution could not write an exception")
        else:
            # Remove obsolete overrides before writing the master: EDS adds an
            # EXDATE when an override is removed. The desired master restores
            # the occurrence. Each step is repeatable after interruption.
            old = [ICalGLib.Component.new_from_string(value) for value in existing]

            wanted = {recurrence_id(comp) for comp in parsed}
            for comp in old:
                old_id = recurrence_id(comp)
                if (
                    old_id
                    and old_id not in wanted
                    and not client.remove_object_sync(
                        event_uid, old_id, ECal.ObjModType.THIS, flags, cancellable
                    )
                ):
                    raise RuntimeError("Evolution could not remove an exception")
            for comp in sorted(parsed, key=lambda c: recurrence_id(c) is not None):
                update_transport_version(client, event_uid, comp, cancellable)
                if not client.modify_object_sync(comp, ECal.ObjModType.THIS, flags, cancellable):
                    raise RuntimeError("Evolution could not update the event")
        saved = series(client, event_uid, cancellable).get(event_uid)
        return json.dumps(
            {"version": digest(saved) if saved is not None else None, "components": saved or []},
            separators=(",", ":"),
        )

    return await run_cancellable(run)


if __name__ == "__main__":
    loop = GLib.MainLoop()
    threading.Thread(target=loop.run, daemon=True).start()
    try:
        mcp.run()
    finally:
        loop.quit()

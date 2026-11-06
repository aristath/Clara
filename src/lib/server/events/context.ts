import { getEventHandle, type EventHandle } from "./store"
import { contextOwner } from "../chat/context-owner"

interface EventContextOptions {
	eventHandle?: EventHandle
	now?: number
	includePast?: boolean
	includeUpcoming?: boolean
}

/** The shared native context owner queries and formats the selected calendar. */
export async function formatEventContext(options: EventContextOptions = {}): Promise<string | null> {
	const event = options.eventHandle ?? getEventHandle()
	return contextOwner({
		op: "events-context",
		now: options.now,
		includePast: options.includePast,
		includeUpcoming: options.includeUpcoming,
		eventsDirectory: event.files.root,
		eventHandle: event.files.handle,
	})
}

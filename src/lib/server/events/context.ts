import { getEventHandle, type EventHandle, type EventOccurrence, type JsonObject } from "./store"

const EVENT_CONTEXT_DAYS = 14
const MAX_PAST_OCCURRENCES = 10
const MAX_UPCOMING_OCCURRENCES = 10
const DAY_MS = 24 * 60 * 60 * 1000

interface EventContextOptions {
	eventHandle?: EventHandle
	now?: number
	includePast?: boolean
	includeUpcoming?: boolean
}

export async function formatEventContext(options: EventContextOptions = {}): Promise<string | null> {
	const event = options.eventHandle ?? getEventHandle()
	const now = options.now ?? Date.now()
	const window = eventContextWindow(now)
	const [past, upcoming] = await Promise.all([
		options.includePast === false
			? null
			: event.queryOccurrences({ from: window.from, to: now - 1, limit: MAX_PAST_OCCURRENCES, descending: true }),
		options.includeUpcoming === false
			? null
			: event.queryOccurrences({ from: now, to: window.to, limit: MAX_UPCOMING_OCCURRENCES, startsOnly: true }),
	])
	const sections: string[] = []
	if (past?.occurrences.length) sections.push("Past:", ...past.occurrences.map(formatOccurrenceLine))
	if (upcoming?.occurrences.length) {
		if (sections.length) sections.push("")
		sections.push("Upcoming:", ...upcoming.occurrences.map(formatOccurrenceLine))
	}
	const warnings = [...new Set([...(past?.warnings ?? []), ...(upcoming?.warnings ?? [])])]
	if (warnings.length) {
		if (sections.length) sections.push("")
		sections.push("Calendar warnings:", ...warnings.map((warning) => "- " + warning))
	}
	return sections.length ? sections.join("\n") : null
}

function eventContextWindow(now: number): { from: number; to: number } {
	return { from: now - EVENT_CONTEXT_DAYS * DAY_MS, to: now + EVENT_CONTEXT_DAYS * DAY_MS }
}

function formatOccurrenceLine(occurrence: EventOccurrence): string {
	const parts = [`event_id=${occurrence.itemId}`, `at=${JSON.stringify(occurrence.at)}`]
	if (occurrence.duration !== "PT0S") parts.push(`duration=${occurrence.duration}`)
	if (occurrence.allDay) parts.push("all_day=true")
	if (occurrence.recurring) parts.push("recurring=true")

	const description = occurrence.description.trim()
	const metadata = metadataSuffix(occurrence.metadata)
	const body = description ? `${occurrence.title}: ${description}` : occurrence.title
	return `- (${parts.join(" ")}) ${body}${metadata}`
}

function metadataSuffix(metadata: JsonObject): string {
	return Object.keys(metadata).length ? ` metadata=${JSON.stringify(metadata)}` : ""
}

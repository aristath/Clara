import { calendarQuery } from "./engine"

export type JsonObject = Record<string, unknown>
export type DateInput = JsonObject | string
type WeekdayCode = "mo" | "tu" | "we" | "th" | "fr" | "sa" | "su"
type Frequency = "yearly" | "monthly" | "weekly" | "daily" | "hourly" | "minutely" | "secondly"

export interface NDay extends JsonObject {
	"@type": "NDay"
	day: WeekdayCode
	nthOfPeriod?: number
}

export interface RecurrenceRule extends JsonObject {
	"@type": "RecurrenceRule"
	frequency: Frequency
	interval?: number
	firstDayOfWeek?: WeekdayCode
	byDay?: NDay[]
	byMonth?: string[]
	byMonthDay?: number[]
	byYearDay?: number[]
	byWeekNo?: number[]
	byHour?: number[]
	byMinute?: number[]
	bySecond?: number[]
	bySetPosition?: number[]
	count?: number
	until?: string
	rscale?: "gregorian"
	skip?: "omit"
}

export interface DatePartsOccurrence {
	at: JsonObject
	epochMs: number
}

export interface NativeSchedule {
	inclusionRules?: RecurrenceRule[]
	additionalDates?: JsonObject[]
	excludedDates?: JsonObject[]
	exclusionRules?: RecurrenceRule[]
	exceptions?: { originalStart: number; replacement?: EventItemInput | null }[]
}

export interface EventItem extends NativeSchedule {
	id: number
	title: string
	description: string
	allDay: boolean
	metadata: JsonObject
	at: JsonObject
	duration: string
	recurrence: RecurrenceRule | null
}

export interface NativeScheduleInput extends Omit<NativeSchedule, "additionalDates" | "excludedDates"> {
	additionalDates?: DateInput[]
	excludedDates?: DateInput[]
}
export interface EventItemInput extends NativeScheduleInput {
	title: string
	description?: string
	allDay?: boolean
	metadata?: JsonObject
	at: DateInput
	duration?: string | null
	recurrence?: JsonObject | null
}

/** Trusted source information supplied by Core adapters rather than event
 * metadata, which remains user-editable calendar content. */
export interface EventMutationContext {
	automationLineage?: string[]
	expectedRevision?: number
}

export interface EventItemPatch extends NativeScheduleInput {
	title?: string
	description?: string
	allDay?: boolean
	metadata?: JsonObject
	at?: DateInput
	duration?: string | null
	recurrence?: JsonObject | null
}

export interface EventOccurrence {
	kind?: "event" | "todo"
	isException?: boolean
	endAt: JsonObject
	itemId: number
	title: string
	description: string
	allDay: boolean
	metadata: JsonObject
	at: JsonObject
	/** The stored series anchor. `at` is the concrete occurrence being projected. */
	seriesAt: JsonObject
	duration: string
	recurrence: RecurrenceRule | null
	recurring: boolean
	startEpochMs: number
	originalStartEpochMs: number
	endEpochMs: number
}

export interface EventOccurrenceQueryResult {
	warnings?: string[]
	occurrences: EventOccurrence[]
	truncated: boolean
	nextCursor: string | null
}
export async function normalizeEventInput(input: EventItemInput, signal?: AbortSignal): Promise<Omit<EventItem, "id">> {
	const { id: _, ...event } = await calendarQuery<EventItem>(
		{
			operation: "normalizeEvent",
			event: {
				id: 0,
				title: input.title,
				description: input.description ?? "",
				allDay: input.allDay ?? false,
				at: input.at,
				duration: input.duration ?? "",
				recurrence: input.recurrence ?? null,
				metadata: input.metadata ?? {},
				inclusionRules: input.inclusionRules,
				additionalDates: input.additionalDates,
				excludedDates: input.excludedDates,
				exclusionRules: input.exclusionRules,
				exceptions: input.exceptions,
			},
		},
		signal,
	)
	return event
}
export function normalizeScheduledDate(
	at: unknown,
	recurrence: unknown,
	signal?: AbortSignal,
): Promise<{ at: JsonObject; recurrence: RecurrenceRule | null }> {
	return calendarQuery(
		{
			operation: "normalizeDate",
			at,
			rule: recurrence ?? undefined,
			requireComplete: true,
		},
		signal,
	)
}
export async function dateEpochMs(at: JsonObject): Promise<number> {
	return (await dateEpochs([at]))[0]
}
export async function dateEpochs(dates: JsonObject[], signal?: AbortSignal): Promise<number[]> {
	const rows = await calendarQuery<{ epochMs: number }[]>({ operation: "dates", dates }, signal)
	return rows.map((row) => row.epochMs)
}
export async function nextRecurrenceDateParts(at: JsonObject, recurrence: JsonObject): Promise<JsonObject | null> {
	const row = await calendarQuery<EventOccurrence | null>({
		operation: "adjacent",
		at,
		rule: recurrence,
		direction: "next",
	})
	return row?.at ?? null
}

async function adjacent(
	at: JsonObject,
	recurrence: JsonObject,
	instant: number,
	inclusive: boolean,
	direction: string,
) {
	const row = await calendarQuery<EventOccurrence | null>({
		operation: "adjacent",
		at,
		rule: recurrence,
		instant,
		inclusive,
		direction,
	})
	return row ? { at: row.at, epochMs: row.startEpochMs } : null
}
export async function nextRecurrenceOccurrence(
	at: JsonObject,
	recurrence: JsonObject,
	instant: number,
	inclusive = false,
) {
	return await adjacent(at, recurrence, instant, inclusive, "next")
}
export async function previousRecurrenceOccurrence(
	at: JsonObject,
	recurrence: JsonObject,
	instant: number,
	inclusive = false,
) {
	return await adjacent(at, recurrence, instant, inclusive, "previous")
}
export function itemMatchesQuery(item: EventItem, query: string): boolean {
	const tokens = query.toLocaleLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []
	const haystack = [
		item.title,
		item.description,
		item.duration,
		JSON.stringify(item.exceptions),
		JSON.stringify(item.inclusionRules),
		JSON.stringify(item.metadata),
		JSON.stringify(item.at),
		JSON.stringify(item.recurrence),
	]
		.join(" ")
		.toLocaleLowerCase()
	return tokens.every((token) => haystack.includes(token))
}

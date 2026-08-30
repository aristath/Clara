import Database from "better-sqlite3"
import type { Database as DatabaseType } from "better-sqlite3"
import { randomUUID } from "node:crypto"
import { mkdirSync } from "node:fs"
import { dirname, join } from "node:path"
import rrule from "rrule"
import type { Options, RRule as RRuleType, Weekday } from "rrule"
import { enqueueAutomationEvent, ensureAutomationEventOutbox } from "../automations/event-outbox"
import { requestAutomationScheduleRefresh } from "../automations/reschedule-signal"
import { CLARA_DIR } from "../core/paths"
import { currentUserId } from "../core/users"
import { installSyncAvailableTriggers } from "../sync/change-signal"

const { RRule, RRuleSet } = rrule

const EVENT_DB_PATH = join(CLARA_DIR, "events.sqlite")
const MAX_TIME_ZONE_SHIFT_MS = 24 * 60 * 60 * 1000
const timeZoneFormatters = new Map<string, Intl.DateTimeFormat>()

export type JsonObject = Record<string, unknown>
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

export interface EventItem {
	id: number
	title: string
	description: string
	allDay: boolean
	metadata: JsonObject
	at: JsonObject
	duration: string
	recurrence: RecurrenceRule | null
}

export interface EventItemInput {
	title: string
	description?: string
	allDay?: boolean
	metadata?: JsonObject
	at: JsonObject
	duration?: string | null
	recurrence?: JsonObject | null
}

/** Trusted source information supplied by Core adapters rather than event
 * metadata, which remains user-editable calendar content. */
export interface EventMutationContext {
	calendarId?: string
	devicePubkey?: string
	automationLineage?: string[]
}

export interface EventItemPatch {
	title?: string
	description?: string
	allDay?: boolean
	metadata?: JsonObject
	at?: JsonObject
	duration?: string | null
	recurrence?: JsonObject | null
}

export interface EventOccurrence {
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
}

export interface EventOccurrenceQueryResult {
	occurrences: EventOccurrence[]
	truncated: boolean
}

interface EventItemRow {
	id: number
	title: string
	description: string
	all_day: number
	metadata: string
	at: string
	duration: string
	recurrence: string | null
}

export interface EventHandle {
	db: DatabaseType
	createItem(input: EventItemInput, context?: EventMutationContext): EventItem
	updateItem(id: number, patch: EventItemPatch, context?: EventMutationContext): EventItem | null
	deleteItem(id: number, context?: EventMutationContext): boolean
	getItem(id: number): EventItem | null
	queryItems(input: { query?: string }): EventItem[]
	queryOccurrences(input: {
		query?: string
		from: JsonObject
		to: JsonObject
		limit?: number
	}): EventOccurrenceQueryResult
	listOccurrences(input: { query?: string; from: JsonObject; to: JsonObject }): EventOccurrence[]
}

/** Exact epoch conversion used by platform calendar adapters. */
export function eventStartEpochMs(at: JsonObject): number {
	return dateObjectToMs(at, "at", "start")
}

/** Apply the event's calendar-aware ISO duration to its start. */
export function eventEndEpochMs(item: Pick<EventItem, "at" | "duration">): number {
	const start = eventStartEpochMs(item.at)
	return durationEndMs(start, normalizeDuration(item.duration), timeZonePart(item.at))
}

export function createEventDb(path = EVENT_DB_PATH): EventHandle {
	if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true })
	const db = new Database(path)
	initializeEventSchema(db)
	installSyncAvailableTriggers(db, currentUserId, [{ table: "event_items", entity: "events" }])
	return buildEventHandle(db)
}

let eventHandle: EventHandle | null = null

export function getEventHandle(): EventHandle {
	eventHandle ??= createEventDb()
	return eventHandle
}

export function __setEventHandleForTests(handle: EventHandle | null): void {
	eventHandle = handle
}

function initializeEventSchema(db: DatabaseType): void {
	db.pragma("journal_mode = WAL")
	db.pragma("foreign_keys = ON")
	db.exec(`
	  CREATE TABLE IF NOT EXISTS event_items (
	    id INTEGER PRIMARY KEY AUTOINCREMENT,
	    title TEXT NOT NULL,
	    description TEXT NOT NULL DEFAULT '',
	    all_day INTEGER NOT NULL DEFAULT 0 CHECK (all_day IN (0, 1)),
	    metadata JSON NOT NULL DEFAULT '{}' CHECK (json_valid(metadata)),
	    at JSON NOT NULL CHECK (json_valid(at)),
	    duration TEXT NOT NULL DEFAULT 'PT0S',
	    recurrence JSON CHECK (recurrence IS NULL OR json_valid(recurrence)),
	    created_at INTEGER NOT NULL,
	    updated_at INTEGER NOT NULL
	  )
	`)
	const columns = db.prepare(`PRAGMA table_info(event_items)`).all() as { name: string }[]
	const migrationNow = Date.now()
	if (!columns.some((column) => column.name === "created_at")) {
		db.exec(`ALTER TABLE event_items ADD COLUMN created_at INTEGER NOT NULL DEFAULT 0`)
		db.prepare(`UPDATE event_items SET created_at = ? WHERE created_at = 0`).run(migrationNow)
	}
	if (!columns.some((column) => column.name === "updated_at")) {
		db.exec(`ALTER TABLE event_items ADD COLUMN updated_at INTEGER NOT NULL DEFAULT 0`)
		db.prepare(`UPDATE event_items SET updated_at = COALESCE(NULLIF(created_at, 0), ?) WHERE updated_at = 0`).run(
			migrationNow,
		)
	}
	ensureAutomationEventOutbox(db)
}

function buildEventHandle(db: DatabaseType): EventHandle {
	const insertItem = db.prepare(`
	  INSERT INTO event_items (title, description, all_day, metadata, at, duration, recurrence, created_at, updated_at)
	  VALUES (@title, @description, @allDay, @metadata, @at, @duration, @recurrence, @now, @now)
	  RETURNING *
	`)
	const getItem = db.prepare(`SELECT * FROM event_items WHERE id = ?`)
	const updateItem = db.prepare(`
	  UPDATE event_items
	  SET title = @title,
	      description = @description,
	      all_day = @allDay,
	      metadata = @metadata,
	      at = @at,
	      duration = @duration,
	      recurrence = @recurrence,
	      updated_at = @now
	  WHERE id = @id
	  RETURNING *
	`)
	const deleteItem = db.prepare(`DELETE FROM event_items WHERE id = ?`)
	const listItems = db.prepare(`
	  SELECT *
	  FROM event_items
	  ORDER BY id ASC
	`)
	const createItemWithEvent = db.transaction((input: EventItemInput, context?: EventMutationContext) => {
		const stored = storedItem(input)
		const now = Date.now()
		const row = insertItem.get({ ...stored, now }) as EventItemRow
		const item = mapEventItem(row)
		enqueueCalendarMutation(item, "created", now, context)
		return item
	})
	const updateItemWithEvent = db.transaction((id: number, patch: EventItemPatch, context?: EventMutationContext) => {
		const currentRow = getItem.get(requiredId(id)) as EventItemRow | undefined
		if (!currentRow) return null
		const current = mapEventItem(currentRow)
		const stored = storedItem({
			title: Object.hasOwn(patch, "title") ? (patch.title ?? "") : current.title,
			description: Object.hasOwn(patch, "description") ? (patch.description ?? "") : current.description,
			allDay: Object.hasOwn(patch, "allDay") ? patch.allDay : current.allDay,
			metadata: Object.hasOwn(patch, "metadata") ? patch.metadata : current.metadata,
			at: Object.hasOwn(patch, "at") ? patch.at! : current.at,
			duration: Object.hasOwn(patch, "duration") ? patch.duration : current.duration,
			recurrence: Object.hasOwn(patch, "recurrence") ? patch.recurrence : current.recurrence,
		})
		const now = Date.now()
		const row = updateItem.get({ id, ...stored, now }) as EventItemRow
		const item = mapEventItem(row)
		enqueueCalendarMutation(item, "updated", now, context)
		return item
	})
	const deleteItemWithEvent = db.transaction((id: number, context?: EventMutationContext) => {
		const currentRow = getItem.get(requiredId(id)) as EventItemRow | undefined
		if (!currentRow) return false
		const current = mapEventItem(currentRow)
		if (deleteItem.run(id).changes !== 1) return false
		const now = Date.now()
		enqueueCalendarMutation(current, "deleted", now, context)
		return true
	})

	const queryOccurrences = (input: {
		query?: string
		from: JsonObject
		to: JsonObject
		limit?: number
	}): EventOccurrenceQueryResult => {
		const query = typeof input.query === "string" ? input.query.trim() : ""
		const range = normalizedQueryRange(input.from, input.to)
		const limit = occurrenceLimit(input.limit)
		const items = (listItems.all() as EventItemRow[]).map(mapEventItem)
		const suppressions = recurrenceExceptionSuppressions(items)
		let truncated = false
		const occurrences = items
			.filter((item) => !query || itemMatchesQuery(item, query))
			.flatMap((item) => {
				const expanded = expandOccurrences(item, range, suppressedStarts(item, suppressions), limit + 1)
				truncated ||= expanded.truncated
				return expanded.occurrences
			})
			.sort((a, b) => compareDateObjects(a.at, b.at) || a.itemId - b.itemId)
		if (occurrences.length > limit) truncated = true
		return { occurrences: occurrences.slice(0, limit), truncated }
	}

	return {
		db,
		createItem(input, context) {
			const item = createItemWithEvent(input, context)
			requestAutomationScheduleRefresh()
			return item
		},
		updateItem(id, patch, context) {
			const item = updateItemWithEvent(id, patch, context)
			if (item) requestAutomationScheduleRefresh()
			return item
		},
		deleteItem(id, context) {
			const deleted = deleteItemWithEvent(id, context)
			if (deleted) requestAutomationScheduleRefresh()
			return deleted
		},
		getItem(id) {
			const row = getItem.get(requiredId(id)) as EventItemRow | undefined
			return row ? mapEventItem(row) : null
		},
		queryItems(input) {
			const query = typeof input.query === "string" ? input.query.trim() : ""
			return (listItems.all() as EventItemRow[])
				.map(mapEventItem)
				.filter((item) => !query || itemMatchesQuery(item, query))
		},
		queryOccurrences,
		listOccurrences(input) {
			return queryOccurrences(input).occurrences
		},
	}

	function enqueueCalendarMutation(
		item: EventItem,
		event: "created" | "updated" | "deleted",
		now: number,
		context?: EventMutationContext,
	): void {
		const calendarId = context?.calendarId ?? calendarIdFromMetadata(item.metadata) ?? "clara"
		enqueueAutomationEvent(
			db,
			{
				id: `calendar:${randomUUID()}`,
				kind: "calendar",
				occurredAt: now,
				payload: {
					event,
					eventId: item.id,
					calendarId,
					title: item.title,
					description: item.description,
					allDay: item.allDay,
					at: item.at,
					duration: item.duration,
					location: typeof item.metadata.location === "string" ? item.metadata.location : null,
					source: context?.devicePubkey ? "android" : "core",
				},
				...(context?.devicePubkey ? { devicePubkey: context.devicePubkey } : {}),
				...(context?.automationLineage?.length ? { lineageRuleIds: context.automationLineage } : {}),
			},
			now,
		)
	}
}

function calendarIdFromMetadata(metadata: JsonObject): string | null {
	if (typeof metadata.calendarId === "string" && metadata.calendarId.trim()) return metadata.calendarId.trim()
	const android = metadata.androidCalendar
	if (android && typeof android === "object" && !Array.isArray(android)) {
		const providerCalendarId = (android as JsonObject).provider_calendar_id
		if (typeof providerCalendarId === "string" && providerCalendarId.trim()) return providerCalendarId.trim()
	}
	return null
}

function storedItem(input: EventItemInput) {
	const title = requiredText(input.title, "title")
	const description = typeof input.description === "string" ? input.description : ""
	const allDay = input.allDay === true ? 1 : 0
	validateDateObject(input.at, "at")
	const duration = normalizeDuration(input.duration)
	const recurrenceRule =
		input.recurrence === undefined || input.recurrence === null ? null : normalizeRecurrenceRule(input.recurrence)
	validateRecurrenceAnchor(input.at, recurrenceRule)
	const metadata = encodeJsonObject(input.metadata ?? {}, "metadata")
	const at = encodeJsonObject(input.at, "at")
	const recurrence = recurrenceRule === null ? null : encodeRecurrence(recurrenceRule)
	return {
		title,
		description,
		allDay,
		metadata,
		at,
		duration,
		recurrence,
	}
}

function expandOccurrences(
	item: EventItem,
	range: { fromMs: number; toMs: number },
	suppressed: ReadonlySet<number> = new Set(),
	limit = DEFAULT_OCCURRENCE_LIMIT,
): EventOccurrenceQueryResult {
	const extension = recurrenceSetExtension(item)
	if (extension?.cancelled) return { occurrences: [], truncated: false }
	const extensionApplies = recurrenceExtensionApplies(item.recurrence, extension)
	const rules = recurrenceRules(item.recurrence, extension, extensionApplies)
	const additionalDates = extensionApplies ? (extension?.additionalDates ?? []) : []
	if (!rules.length && !additionalDates.length) {
		return {
			occurrences: itemOverlapsRange(item, range)
				? [occurrenceFromItem(item, item.at, extension?.exceptionOf !== undefined)]
				: [],
			truncated: false,
		}
	}

	const dtstart = recurrenceStartDate(item.at, range.fromMs)
	const duration = effectiveDuration(item.allDay, item.duration)
	const timeZone = timeZonePart(item.at)
	const padding = durationSearchPaddingMs(duration) + (timeZone ? MAX_TIME_ZONE_SHIFT_MS : 0)
	const searchFrom = new Date(epochToFloatingMs(range.fromMs - padding, timeZone))
	const searchTo = new Date(epochToFloatingMs(range.toMs, timeZone))
	const set = new RRuleSet()
	for (const rule of rules) set.rrule(recurrenceRuleForItem(rule, dtstart))
	for (const date of additionalDates) set.rdate(new Date(epochToFloatingMs(date, timeZone)))
	for (const rule of extensionApplies ? (extension?.exclusionRules ?? []) : [])
		set.exrule(recurrenceRuleForItem(rule, dtstart))
	for (const date of extensionApplies ? (extension?.excludedDates ?? []) : [])
		set.exdate(new Date(epochToFloatingMs(date, timeZone)))
	const dates = set.between(searchFrom, searchTo, true, (_date, length) => length < limit + 1)
	const truncated = dates.length > limit

	return {
		occurrences: dates
			.slice(0, limit)
			.map((date) => {
				const at = floatingDateToObject(date.getTime(), item.at)
				return occurrenceFromItem(item, at, true)
			})
			.filter((occurrence) => {
				return runCatchingOccurrence(() => {
					const atMs = dateObjectToMs(occurrence.at, "at", "start")
					if (suppressed.has(atMs)) return false
					return occurrenceOverlapsRange(
						atMs,
						occurrence.allDay,
						occurrence.duration,
						range,
						timeZonePart(occurrence.at),
					)
				})
			}),
		truncated,
	}
}

function occurrenceLimit(value: number | undefined): number {
	if (value === undefined) return DEFAULT_OCCURRENCE_LIMIT
	if (!Number.isSafeInteger(value) || value <= 0 || value > MAX_OCCURRENCE_LIMIT) {
		throw new Error(`occurrence limit must be between 1 and ${MAX_OCCURRENCE_LIMIT}`)
	}
	return value
}

const DEFAULT_OCCURRENCE_LIMIT = 20_000
const MAX_OCCURRENCE_LIMIT = 100_000

interface RecurrenceSetExtension {
	sourceIds: string[]
	rules: RecurrenceRule[]
	additionalDates: number[]
	exclusionRules: RecurrenceRule[]
	excludedDates: number[]
	exceptionOf?: string
	originalStart?: number
	cancelled: boolean
}

function recurrenceSetExtension(item: EventItem): RecurrenceSetExtension | null {
	const value = item.metadata.recurrenceSet
	if (!isJsonRecord(value) || value["@type"] !== "RecurrenceSet") return null
	return {
		sourceIds: stringArray(value.sourceIds),
		rules: recurrenceRuleArray(value.rules),
		additionalDates: epochArray(value.additionalDates),
		exclusionRules: recurrenceRuleArray(value.exclusionRules),
		excludedDates: epochArray(value.excludedDates),
		...(typeof value.exceptionOf === "string" ? { exceptionOf: value.exceptionOf } : {}),
		...(typeof value.originalStart === "number" && Number.isSafeInteger(value.originalStart)
			? { originalStart: value.originalStart }
			: {}),
		cancelled: value.cancelled === true,
	}
}

function recurrenceRules(
	current: RecurrenceRule | null,
	extension: RecurrenceSetExtension | null,
	extensionApplies: boolean,
): RecurrenceRule[] {
	if (!current) return []
	if (extensionApplies && extension?.rules[0]) return extension.rules
	return [current]
}

function recurrenceExtensionApplies(current: RecurrenceRule | null, extension: RecurrenceSetExtension | null): boolean {
	if (!extension) return false
	if (!extension.rules.length) return current === null
	return current !== null && JSON.stringify(current) === JSON.stringify(extension.rules[0])
}

function recurrenceExceptionSuppressions(items: EventItem[]): Map<string, Set<number>> {
	const result = new Map<string, Set<number>>()
	for (const item of items) {
		const extension = recurrenceSetExtension(item)
		if (!extension?.exceptionOf || extension.originalStart === undefined) continue
		const starts = result.get(extension.exceptionOf) ?? new Set<number>()
		starts.add(extension.originalStart)
		result.set(extension.exceptionOf, starts)
	}
	return result
}

function suppressedStarts(item: EventItem, suppressions: Map<string, Set<number>>): Set<number> {
	const result = new Set<number>()
	for (const sourceId of recurrenceSetExtension(item)?.sourceIds ?? []) {
		for (const start of suppressions.get(sourceId) ?? []) result.add(start)
	}
	return result
}

function recurrenceRuleArray(value: unknown): RecurrenceRule[] {
	if (!Array.isArray(value)) return []
	return value.flatMap((rule) => {
		if (!isJsonRecord(rule)) return []
		try {
			return [normalizeRecurrenceRule(rule)]
		} catch {
			return []
		}
	})
}

function stringArray(value: unknown): string[] {
	return Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === "string") : []
}

function epochArray(value: unknown): number[] {
	return Array.isArray(value)
		? value.filter(
				(entry): entry is number => typeof entry === "number" && Number.isSafeInteger(entry) && entry >= 0,
			)
		: []
}

function isJsonRecord(value: unknown): value is JsonObject {
	return typeof value === "object" && value !== null && !Array.isArray(value)
}

function runCatchingOccurrence(check: () => boolean): boolean {
	try {
		return check()
	} catch {
		return false
	}
}

function occurrenceFromItem(item: EventItem, at: JsonObject, recurring: boolean): EventOccurrence {
	return {
		itemId: item.id,
		title: item.title,
		description: item.description,
		allDay: item.allDay,
		metadata: item.metadata,
		at,
		seriesAt: item.at,
		duration: item.duration,
		recurrence: item.recurrence,
		recurring,
	}
}

export function itemMatchesQuery(item: EventItem, query: string): boolean {
	const needles = queryTokens(query)
	if (!needles.length) return true
	const haystack = [
		item.title,
		item.description,
		JSON.stringify(item.metadata),
		JSON.stringify(item.at),
		item.duration,
		JSON.stringify(item.recurrence),
	]
		.join(" ")
		.toLocaleLowerCase()
	return needles.every((needle) => haystack.includes(needle))
}

function queryTokens(query: string): string[] {
	return query.toLocaleLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []
}

function mapEventItem(row: EventItemRow): EventItem {
	return {
		id: row.id,
		title: row.title,
		description: row.description,
		allDay: row.all_day === 1,
		metadata: JSON.parse(row.metadata) as JsonObject,
		at: JSON.parse(row.at) as JsonObject,
		duration: normalizeDuration(row.duration),
		recurrence: row.recurrence === null ? null : normalizeRecurrenceRule(JSON.parse(row.recurrence)),
	}
}

function encodeJsonObject(value: JsonObject | undefined, field: string): string {
	if (typeof value !== "object" || value === null || Array.isArray(value)) {
		throw new Error(`${field} must be an object`)
	}
	return JSON.stringify(value)
}

function encodeRecurrence(value: RecurrenceRule): string {
	return JSON.stringify(normalizeRecurrenceRule(value))
}

export function normalizeRecurrenceRule(value: unknown): RecurrenceRule {
	if (typeof value !== "object" || value === null || Array.isArray(value)) {
		throw new Error("recurrence must be a RecurrenceRule object")
	}
	const rule = value as JsonObject
	const allowed = new Set([
		"@type",
		"frequency",
		"interval",
		"firstDayOfWeek",
		"byDay",
		"byMonth",
		"byMonthDay",
		"byYearDay",
		"byWeekNo",
		"byHour",
		"byMinute",
		"bySecond",
		"bySetPosition",
		"count",
		"until",
		"rscale",
		"skip",
	])
	for (const key of Object.keys(rule)) {
		if (!allowed.has(key)) throw new Error(`recurrence field ${key} is not supported`)
	}
	if (rule["@type"] !== "RecurrenceRule") throw new Error("recurrence @type must be RecurrenceRule")
	const frequency = recurrenceFrequency(rule.frequency)
	const normalized: RecurrenceRule = {
		"@type": "RecurrenceRule",
		frequency,
	}

	if (rule.interval !== undefined) normalized.interval = positiveInteger(rule.interval, "recurrence.interval")
	if (rule.firstDayOfWeek !== undefined)
		normalized.firstDayOfWeek = weekdayCode(rule.firstDayOfWeek, "recurrence.firstDayOfWeek")
	if (rule.byDay !== undefined) normalized.byDay = nDayList(rule.byDay)
	if (rule.count !== undefined && rule.until !== undefined)
		throw new Error("recurrence must not include both count and until")
	if (rule.byMonth !== undefined) normalized.byMonth = monthList(rule.byMonth)
	if (rule.byMonthDay !== undefined)
		normalized.byMonthDay = integerList(rule.byMonthDay, "recurrence.byMonthDay", -31, 31, { disallowZero: true })
	if (rule.byYearDay !== undefined)
		normalized.byYearDay = integerList(rule.byYearDay, "recurrence.byYearDay", -366, 366, { disallowZero: true })
	if (rule.byWeekNo !== undefined)
		normalized.byWeekNo = integerList(rule.byWeekNo, "recurrence.byWeekNo", -53, 53, { disallowZero: true })
	if (rule.byHour !== undefined) normalized.byHour = integerList(rule.byHour, "recurrence.byHour", 0, 23)
	if (rule.byMinute !== undefined) normalized.byMinute = integerList(rule.byMinute, "recurrence.byMinute", 0, 59)
	if (rule.bySecond !== undefined) normalized.bySecond = integerList(rule.bySecond, "recurrence.bySecond", 0, 60)
	if (rule.bySetPosition !== undefined)
		normalized.bySetPosition = integerList(rule.bySetPosition, "recurrence.bySetPosition", -366, 366, {
			disallowZero: true,
		})
	if (rule.count !== undefined) normalized.count = positiveInteger(rule.count, "recurrence.count")
	if (rule.until !== undefined) normalized.until = localDateTimeString(rule.until, "recurrence.until")
	if (rule.rscale !== undefined) {
		if (rule.rscale !== "gregorian") throw new Error("recurrence.rscale only supports gregorian")
		normalized.rscale = "gregorian"
	}
	if (rule.skip !== undefined) {
		if (rule.skip !== "omit") throw new Error("recurrence.skip only supports omit")
		normalized.skip = "omit"
	}

	return normalized
}

/**
 * Return the first recurrence strictly after a concrete wall-clock anchor.
 * This uses the same JSCalendar validation, rrule mapping, and floating-time
 * conversion as event expansion so todos and events cannot drift into subtly
 * different recurrence dialects.
 */
export function nextRecurrenceDateParts(at: JsonObject, recurrence: JsonObject): JsonObject | null {
	validateDateObject(at, "at")
	if (!hasFullDate(at)) throw new Error("recurring todo due_at must include year, month, and day")
	const normalized = normalizeRecurrenceRule(recurrence)
	validateRecurrenceAnchor(at, normalized)
	const floating = { ...at }
	delete floating.timeZone
	const start = new Date(dateObjectToMs(floating, "at", "start"))
	const next = recurrenceRuleForItem(normalized, start).after(start, false)
	return next ? floatingDateToObject(next.getTime(), at) : null
}

/** Resolve complete Clara wall-clock date parts to one exact instant. Ambiguous
 * fall-back times use the earlier instant; non-existent spring-forward times
 * are rejected. */
export function datePartsToEpochMs(at: JsonObject, field = "at"): number {
	validateDateObject(at, field)
	return dateObjectToMs(at, field, "start")
}

/** Find the first valid recurrence at or after an instant without shifting its
 * configured wall time across daylight-saving changes. */
export function nextRecurrenceOccurrence(
	at: JsonObject,
	recurrence: JsonObject,
	fromEpochMs: number,
	inclusive = false,
): DatePartsOccurrence | null {
	return adjacentRecurrenceOccurrence(at, recurrence, fromEpochMs, inclusive, "next")
}

/** Find the most recent valid recurrence at or before an instant. */
export function previousRecurrenceOccurrence(
	at: JsonObject,
	recurrence: JsonObject,
	fromEpochMs: number,
	inclusive = false,
): DatePartsOccurrence | null {
	return adjacentRecurrenceOccurrence(at, recurrence, fromEpochMs, inclusive, "previous")
}

function adjacentRecurrenceOccurrence(
	at: JsonObject,
	recurrence: JsonObject,
	fromEpochMs: number,
	inclusive: boolean,
	direction: "next" | "previous",
): DatePartsOccurrence | null {
	validateDateObject(at, "at")
	if (!hasFullDate(at)) throw new Error("recurrence at must include year, month, and day")
	if (!Number.isSafeInteger(fromEpochMs)) throw new Error("recurrence search instant must be an integer epoch")
	const normalized = normalizeRecurrenceRule(recurrence)
	validateRecurrenceAnchor(at, normalized)
	const timeZone = timeZonePart(at)
	const floatingAnchor = { ...at }
	delete floatingAnchor.timeZone
	const start = new Date(dateObjectToMs(floatingAnchor, "at", "start"))
	const rule = recurrenceRuleForItem(normalized, start)
	let cursor = new Date(epochToFloatingMs(fromEpochMs, timeZone))
	let includeCursor = inclusive
	for (let attempts = 0; attempts < 400; attempts += 1) {
		const candidate = direction === "next" ? rule.after(cursor, includeCursor) : rule.before(cursor, includeCursor)
		if (!candidate) return null
		const candidateAt = floatingDateToObject(candidate.getTime(), at)
		try {
			const epochMs = dateObjectToMs(candidateAt, "at", "start")
			const inRange =
				direction === "next"
					? inclusive
						? epochMs >= fromEpochMs
						: epochMs > fromEpochMs
					: inclusive
						? epochMs <= fromEpochMs
						: epochMs < fromEpochMs
			if (inRange) return { at: candidateAt, epochMs }
		} catch {
			// A recurring wall time can be absent during a DST jump. JSCalendar
			// supports skip=omit, and omission is the only supported policy here.
		}
		cursor = candidate
		includeCursor = false
	}
	throw new Error("recurrence search exceeded invalid local-time bound")
}

function normalizedQueryRange(from: JsonObject, to: JsonObject): { fromMs: number; toMs: number } {
	const fromMs = dateObjectToMs(from, "from", "start")
	const toMs = dateObjectToMs(to, "to", "end")
	if (toMs < fromMs) throw new Error("to must be greater than or equal to from")
	return { fromMs, toMs }
}

function itemOverlapsRange(item: EventItem, range: { fromMs: number; toMs: number }): boolean {
	const atMs = dateObjectToMs(item.at, "at", "start", { allowPartial: true })
	if (atMs === null) return false
	return occurrenceOverlapsRange(atMs, item.allDay, item.duration, range, timeZonePart(item.at))
}

function recurrenceStartDate(at: JsonObject, rangeFromMs: number): Date {
	const rangeFrom = floatingParts(rangeFromMs, timeZonePart(at))
	const month = integerPart(at.month)
	const day = integerPart(at.day)
	const year =
		month === null || day === null ? rangeFrom.year : validYearForMonthDayOnOrBefore(rangeFrom.year, month, day)
	const defaults = {
		year,
		month: rangeFrom.month,
		day: rangeFrom.day,
	}
	return new Date(dateObjectToFloatingMs(at, "at", "start", { defaults }))
}

function validYearForMonthDayOnOrBefore(year: number, month: number, day: number): number {
	for (let candidate = year; candidate >= 1; candidate -= 1) {
		if (day <= maxMonthDay(month, candidate)) return candidate
	}
	for (let candidate = year + 1; candidate <= 9999; candidate += 1) {
		if (day <= maxMonthDay(month, candidate)) return candidate
	}
	return year
}

function occurrenceOverlapsRange(
	atMs: number,
	allDay: boolean,
	duration: string,
	range: { fromMs: number; toMs: number },
	timeZone: string | null = null,
): boolean {
	const effective = effectiveDuration(allDay, duration)
	const endMs = durationEndMs(atMs, effective, timeZone)
	return atMs <= range.toMs && (effective === "PT0S" ? atMs >= range.fromMs : endMs > range.fromMs)
}

function effectiveDuration(allDay: boolean, duration: string): string {
	return allDay && duration === "PT0S" ? "P1D" : duration
}

function recurrenceRuleForItem(rule: RecurrenceRule, dtstart: Date): RRuleType {
	const options: Partial<Options> = {
		freq: frequencyToRRule(rule.frequency),
		dtstart,
		interval: rule.interval ?? 1,
	}
	if (rule.firstDayOfWeek) options.wkst = dayToRRule(rule.firstDayOfWeek)
	if (rule.byDay)
		options.byweekday = rule.byDay.map((day) => {
			const weekday = dayToRRule(day.day)
			return day.nthOfPeriod === undefined ? weekday : weekday.nth(day.nthOfPeriod)
		})
	if (rule.byMonth) options.bymonth = rule.byMonth.map(Number)
	if (rule.byMonthDay) options.bymonthday = rule.byMonthDay
	if (rule.byYearDay) options.byyearday = rule.byYearDay
	if (rule.byWeekNo) options.byweekno = rule.byWeekNo
	if (rule.byHour) options.byhour = rule.byHour
	if (rule.byMinute) options.byminute = rule.byMinute
	if (rule.bySecond) options.bysecond = rule.bySecond
	if (rule.bySetPosition) options.bysetpos = rule.bySetPosition
	if (rule.count) options.count = rule.count
	if (rule.until) options.until = new Date(localDateTimeStringToMs(rule.until))
	return new RRule(options)
}

function floatingDateToObject(ms: number, template: JsonObject): JsonObject {
	const date = new Date(ms)
	const value: JsonObject = {
		year: date.getUTCFullYear(),
		month: date.getUTCMonth() + 1,
		day: date.getUTCDate(),
	}
	if (hasTimeParts(template)) {
		value.hour = date.getUTCHours()
		if (Object.hasOwn(template, "minute") || date.getUTCMinutes() !== 0) value.minute = date.getUTCMinutes()
		if (Object.hasOwn(template, "second") || date.getUTCSeconds() !== 0) value.second = date.getUTCSeconds()
		if (Object.hasOwn(template, "millisecond") || date.getUTCMilliseconds() !== 0)
			value.millisecond = date.getUTCMilliseconds()
	}
	const timeZone = timeZonePart(template)
	if (timeZone) value.timeZone = timeZone
	return value
}

function hasTimeParts(value: JsonObject): boolean {
	return ["hour", "minute", "second", "millisecond"].some((part) => Object.hasOwn(value, part))
}

function compareDateObjects(a: JsonObject, b: JsonObject): number {
	return dateObjectToMs(a, "at", "start") - dateObjectToMs(b, "at", "start")
}

interface DurationParts {
	years: number
	months: number
	weeks: number
	days: number
	hours: number
	minutes: number
	seconds: number
}

function normalizeDuration(value: string | null | undefined): string {
	if (value === undefined || value === null || value === "") return "PT0S"
	if (typeof value !== "string") throw new Error("duration must be an ISO 8601 duration string")
	return canonicalDuration(parseDuration(value))
}

function parseDuration(value: string): DurationParts {
	const match = /^P(?:(\d+)Y)?(?:(\d+)M)?(?:(\d+)W)?(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?)?$/i.exec(
		value.trim(),
	)
	if (!match) throw new Error("duration must be an ISO 8601 duration string")
	const [, years, months, weeks, days, hours, minutes, seconds] = match
	const duration: DurationParts = {
		years: numberPart(years),
		months: numberPart(months),
		weeks: numberPart(weeks),
		days: numberPart(days),
		hours: numberPart(hours),
		minutes: numberPart(minutes),
		seconds: numberPart(seconds),
	}
	const hasWeeks = duration.weeks > 0
	const hasOtherDateParts = duration.years > 0 || duration.months > 0 || duration.days > 0
	const hasTimeParts = duration.hours > 0 || duration.minutes > 0 || duration.seconds > 0
	if (hasWeeks && (hasOtherDateParts || hasTimeParts))
		throw new Error("duration weeks cannot be combined with other duration fields")
	if (!hasWeeks && !hasOtherDateParts && !hasTimeParts && !value.includes("0"))
		throw new Error("duration must include at least one duration field")
	return duration
}

function canonicalDuration(duration: DurationParts): string {
	const dateParts = [
		duration.years ? `${duration.years}Y` : "",
		duration.months ? `${duration.months}M` : "",
		duration.weeks ? `${duration.weeks}W` : "",
		duration.days ? `${duration.days}D` : "",
	].join("")
	const timeParts = [
		duration.hours ? `${duration.hours}H` : "",
		duration.minutes ? `${duration.minutes}M` : "",
		duration.seconds ? `${duration.seconds}S` : "",
	].join("")
	if (!dateParts && !timeParts) return "PT0S"
	return `P${dateParts}${timeParts ? `T${timeParts}` : ""}`
}

function durationEndMs(atMs: number, duration: string, timeZone: string | null = null): number {
	const parts = parseDuration(duration)
	if (!timeZone) return addDuration(new Date(atMs), parts).getTime()
	const local = new Date(epochToFloatingMs(atMs, timeZone))
	local.setUTCFullYear(local.getUTCFullYear() + parts.years)
	local.setUTCMonth(local.getUTCMonth() + parts.months)
	local.setUTCDate(local.getUTCDate() + parts.weeks * 7 + parts.days)
	const dateAdjusted =
		zonedWallTimeToMs(local.getTime(), timeZone, "duration end", "compatible") +
		(parts.hours * 60 * 60 + parts.minutes * 60 + parts.seconds) * 1000
	return dateAdjusted
}

function durationSearchPaddingMs(duration: string): number {
	const parts = parseDuration(duration)
	return (
		(parts.years * 366 + parts.months * 31 + parts.weeks * 7 + parts.days) * 24 * 60 * 60 * 1000 +
		parts.hours * 60 * 60 * 1000 +
		parts.minutes * 60 * 1000 +
		parts.seconds * 1000
	)
}

function addDuration(date: Date, duration: DurationParts): Date {
	const result = new Date(date.getTime())
	result.setUTCFullYear(result.getUTCFullYear() + duration.years)
	result.setUTCMonth(result.getUTCMonth() + duration.months)
	result.setUTCDate(result.getUTCDate() + duration.weeks * 7 + duration.days)
	result.setUTCHours(result.getUTCHours() + duration.hours)
	result.setUTCMinutes(result.getUTCMinutes() + duration.minutes)
	result.setUTCSeconds(result.getUTCSeconds() + duration.seconds)
	return result
}

function numberPart(value: string | undefined): number {
	return value === undefined ? 0 : Number(value)
}

function dateObjectToMs(value: JsonObject, field: string, boundary: "start" | "end"): number
function dateObjectToMs(
	value: JsonObject,
	field: string,
	boundary: "start" | "end",
	options: { defaults: { year: number; month: number; day: number } },
): number
function dateObjectToMs(
	value: JsonObject,
	field: string,
	boundary: "start" | "end",
	options: { allowPartial: true },
): number | null
function dateObjectToMs(
	value: JsonObject,
	field: string,
	boundary: "start" | "end",
	options: { allowPartial?: boolean; defaults?: { year: number; month: number; day: number } } = {},
): number | null {
	const year = integerPart(value.year) ?? options.defaults?.year ?? null
	const month = integerPart(value.month) ?? options.defaults?.month ?? null
	const day = integerPart(value.day) ?? options.defaults?.day ?? null
	if (year === null || month === null || day === null) {
		if (options.allowPartial) return null
		throw new Error(`${field} must include integer year, month, and day`)
	}

	const hour = integerPart(value.hour) ?? (boundary === "end" ? 23 : 0)
	const minute = integerPart(value.minute) ?? (boundary === "end" ? 59 : 0)
	const second = integerPart(value.second) ?? (boundary === "end" ? 59 : 0)
	const millisecond = integerPart(value.millisecond) ?? (boundary === "end" ? 999 : 0)
	const date = new Date(Date.UTC(year, month - 1, day, hour, minute, second, millisecond))
	if (
		date.getUTCFullYear() !== year ||
		date.getUTCMonth() !== month - 1 ||
		date.getUTCDate() !== day ||
		date.getUTCHours() !== hour ||
		date.getUTCMinutes() !== minute ||
		date.getUTCSeconds() !== second ||
		date.getUTCMilliseconds() !== millisecond
	) {
		throw new Error(`${field} has invalid date parts`)
	}
	const timeZone = timeZonePart(value, field)
	return timeZone ? zonedWallTimeToMs(date.getTime(), timeZone, field) : date.getTime()
}

function validateDateObject(value: JsonObject, field: string): void {
	if (typeof value !== "object" || value === null || Array.isArray(value))
		throw new Error(`${field} must be an object`)
	const year = optionalIntegerPart(value.year, `${field}.year`, 1, 9999)
	const month = optionalIntegerPart(value.month, `${field}.month`, 1, 12)
	const day = optionalIntegerPart(value.day, `${field}.day`, 1, 31)
	optionalIntegerPart(value.hour, `${field}.hour`, 0, 23)
	optionalIntegerPart(value.minute, `${field}.minute`, 0, 59)
	optionalIntegerPart(value.second, `${field}.second`, 0, 59)
	optionalIntegerPart(value.millisecond, `${field}.millisecond`, 0, 999)
	timeZonePart(value, field)

	if (month !== null && day !== null && day > maxMonthDay(month, year)) {
		throw new Error(`${field} has invalid date parts`)
	}
	if (year !== null && month !== null && day !== null) {
		dateObjectToMs(value, field, "start")
	}
}

function dateObjectToFloatingMs(
	value: JsonObject,
	field: string,
	boundary: "start" | "end",
	options: { defaults: { year: number; month: number; day: number } },
): number {
	const floating = { ...value }
	delete floating.timeZone
	return dateObjectToMs(floating, field, boundary, options)
}

interface WallDateParts {
	year: number
	month: number
	day: number
	hour: number
	minute: number
	second: number
	millisecond: number
}

function timeZonePart(value: JsonObject, field = "at"): string | null {
	if (value.timeZone === undefined || value.timeZone === null) return null
	if (typeof value.timeZone !== "string" || !value.timeZone.trim()) {
		throw new Error(`${field}.timeZone must be an IANA time-zone identifier`)
	}
	const timeZone = value.timeZone.trim()
	timeZoneFormatter(timeZone, field)
	return timeZone
}

function timeZoneFormatter(timeZone: string, field: string): Intl.DateTimeFormat {
	const cached = timeZoneFormatters.get(timeZone)
	if (cached) return cached
	try {
		const formatter = new Intl.DateTimeFormat("en-US-u-ca-gregory-nu-latn", {
			timeZone,
			year: "numeric",
			month: "2-digit",
			day: "2-digit",
			hour: "2-digit",
			minute: "2-digit",
			second: "2-digit",
			hourCycle: "h23",
		})
		formatter.formatToParts(0)
		timeZoneFormatters.set(timeZone, formatter)
		return formatter
	} catch {
		throw new Error(`${field}.timeZone must be an IANA time-zone identifier`)
	}
}

function floatingParts(ms: number, timeZone: string | null): WallDateParts {
	if (!timeZone) {
		const date = new Date(ms)
		return {
			year: date.getUTCFullYear(),
			month: date.getUTCMonth() + 1,
			day: date.getUTCDate(),
			hour: date.getUTCHours(),
			minute: date.getUTCMinutes(),
			second: date.getUTCSeconds(),
			millisecond: date.getUTCMilliseconds(),
		}
	}
	const values = new Map(
		timeZoneFormatter(timeZone, "at")
			.formatToParts(ms)
			.map((part) => [part.type, part.value]),
	)
	return {
		year: Number(values.get("year")),
		month: Number(values.get("month")),
		day: Number(values.get("day")),
		hour: Number(values.get("hour")),
		minute: Number(values.get("minute")),
		second: Number(values.get("second")),
		millisecond: ((ms % 1000) + 1000) % 1000,
	}
}

function epochToFloatingMs(ms: number, timeZone: string | null): number {
	if (!timeZone) return ms
	const value = floatingParts(ms, timeZone)
	return Date.UTC(value.year, value.month - 1, value.day, value.hour, value.minute, value.second, value.millisecond)
}

function zonedWallTimeToMs(
	wallMs: number,
	timeZone: string,
	field: string,
	disambiguation: "reject" | "compatible" = "reject",
): number {
	const target = floatingParts(wallMs, null)
	const offsets = new Set(
		[-MAX_TIME_ZONE_SHIFT_MS, 0, MAX_TIME_ZONE_SHIFT_MS].map((shift) => {
			const probe = wallMs + shift
			return epochToFloatingMs(probe, timeZone) - probe
		}),
	)
	const candidates = [...offsets]
		.map((offset) => wallMs - offset)
		.filter((candidate) => sameWallDate(floatingParts(candidate, timeZone), target))
		.sort((a, b) => a - b)
	if (!candidates.length && disambiguation === "compatible") {
		const shifted = [...offsets]
			.map((offset) => wallMs - offset)
			.map((candidate) => ({ candidate, wall: epochToFloatingMs(candidate, timeZone) }))
			.filter((value) => value.wall > wallMs)
			.sort((a, b) => a.wall - b.wall || a.candidate - b.candidate)
		if (shifted.length) return shifted[0].candidate
	}
	if (!candidates.length) throw new Error(`${field} is not a valid local time in ${timeZone}`)
	return candidates[0]
}

function sameWallDate(a: WallDateParts, b: WallDateParts): boolean {
	return (
		a.year === b.year &&
		a.month === b.month &&
		a.day === b.day &&
		a.hour === b.hour &&
		a.minute === b.minute &&
		a.second === b.second &&
		a.millisecond === b.millisecond
	)
}

function validateRecurrenceAnchor(at: JsonObject, recurrence: RecurrenceRule | null): void {
	if (recurrence === null || hasFullDate(at)) return
	if (isSimpleYearlyPartialDateRule(at, recurrence)) return
	throw new Error("recurrence requires at.year, at.month, and at.day unless it is a simple yearly month/day rule")
}

function isSimpleYearlyPartialDateRule(at: JsonObject, recurrence: RecurrenceRule): boolean {
	return (
		integerPart(at.month) !== null &&
		integerPart(at.day) !== null &&
		recurrence.frequency === "yearly" &&
		(recurrence.interval === undefined || recurrence.interval === 1) &&
		recurrence.count === undefined &&
		recurrence.until === undefined &&
		recurrence.byDay === undefined &&
		recurrence.byMonth === undefined &&
		recurrence.byMonthDay === undefined &&
		recurrence.byYearDay === undefined &&
		recurrence.byWeekNo === undefined &&
		recurrence.bySetPosition === undefined
	)
}

function hasFullDate(value: JsonObject): boolean {
	return integerPart(value.year) !== null && integerPart(value.month) !== null && integerPart(value.day) !== null
}

function recurrenceFrequency(value: unknown): Frequency {
	const frequencies: Frequency[] = ["yearly", "monthly", "weekly", "daily", "hourly", "minutely", "secondly"]
	if (typeof value !== "string" || !frequencies.includes(value as Frequency)) {
		throw new Error("recurrence.frequency is required")
	}
	return value as Frequency
}

function frequencyToRRule(value: Frequency): number {
	const map: Record<Frequency, number> = {
		yearly: RRule.YEARLY,
		monthly: RRule.MONTHLY,
		weekly: RRule.WEEKLY,
		daily: RRule.DAILY,
		hourly: RRule.HOURLY,
		minutely: RRule.MINUTELY,
		secondly: RRule.SECONDLY,
	}
	return map[value]
}

function nDayList(value: unknown): NDay[] {
	if (!Array.isArray(value) || value.length === 0) throw new Error("recurrence.byDay must be a non-empty array")
	return value.map((entry) => {
		if (typeof entry !== "object" || entry === null || Array.isArray(entry)) {
			throw new Error("recurrence.byDay entries must be NDay objects")
		}
		const day = entry as JsonObject
		if (day["@type"] !== "NDay") throw new Error("recurrence.byDay entry @type must be NDay")
		const normalized: NDay = {
			"@type": "NDay",
			day: weekdayCode(day.day, "recurrence.byDay.day"),
		}
		if (day.nthOfPeriod !== undefined) {
			normalized.nthOfPeriod = integerInRange(day.nthOfPeriod, "recurrence.byDay.nthOfPeriod", -53, 53, {
				disallowZero: true,
			})
		}
		return normalized
	})
}

function monthList(value: unknown): string[] {
	if (!Array.isArray(value) || value.length === 0) throw new Error("recurrence.byMonth must be a non-empty array")
	return value.map((entry) => {
		if (typeof entry !== "string" || !/^(?:[1-9]|1[0-2])$/.test(entry)) {
			throw new Error("recurrence.byMonth must contain month strings from 1 to 12")
		}
		return entry
	})
}

function integerList(
	value: unknown,
	field: string,
	min: number,
	max: number,
	options: { disallowZero?: boolean } = {},
): number[] {
	if (!Array.isArray(value) || value.length === 0) throw new Error(`${field} must be a non-empty array`)
	return value.map((entry) => integerInRange(entry, field, min, max, options))
}

function integerInRange(
	value: unknown,
	field: string,
	min: number,
	max: number,
	options: { disallowZero?: boolean } = {},
): number {
	if (
		typeof value !== "number" ||
		!Number.isInteger(value) ||
		value < min ||
		value > max ||
		(options.disallowZero && value === 0)
	) {
		throw new Error(
			`${field} must contain integers from ${min} to ${max}${options.disallowZero ? ", excluding 0" : ""}`,
		)
	}
	return value
}

function positiveInteger(value: unknown, field: string): number {
	if (typeof value !== "number" || !Number.isInteger(value) || value < 1)
		throw new Error(`${field} must be a positive integer`)
	return value
}

function weekdayCode(value: unknown, field: string): WeekdayCode {
	const days: WeekdayCode[] = ["mo", "tu", "we", "th", "fr", "sa", "su"]
	if (typeof value !== "string" || !days.includes(value as WeekdayCode))
		throw new Error(`${field} must be a weekday code`)
	return value as WeekdayCode
}

function dayToRRule(day: WeekdayCode): Weekday {
	const map: Record<WeekdayCode, Weekday> = {
		mo: RRule.MO,
		tu: RRule.TU,
		we: RRule.WE,
		th: RRule.TH,
		fr: RRule.FR,
		sa: RRule.SA,
		su: RRule.SU,
	}
	return map[day]
}

function localDateTimeString(value: unknown, field: string): string {
	if (typeof value !== "string") throw new Error(`${field} must be a local date-time string`)
	localDateTimeStringToMs(value)
	return value
}

function localDateTimeStringToMs(value: string): number {
	const match = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2}))?$/.exec(value)
	if (!match) throw new Error("recurrence.until must use YYYY-MM-DDTHH:mm[:ss]")
	const [, year, month, day, hour, minute, second] = match
	return dateObjectToMs(
		{
			year: Number(year),
			month: Number(month),
			day: Number(day),
			hour: Number(hour),
			minute: Number(minute),
			second: second === undefined ? 0 : Number(second),
		},
		"recurrence.until",
		"start",
	)
}

function integerPart(value: unknown): number | null {
	return Number.isInteger(value) ? (value as number) : null
}

function optionalIntegerPart(value: unknown, field: string, min: number, max: number): number | null {
	if (value === undefined || value === null) return null
	if (typeof value !== "number" || !Number.isInteger(value) || value < min || value > max) {
		throw new Error(`${field} must be an integer from ${min} to ${max}`)
	}
	return value
}

function maxMonthDay(month: number, year: number | null): number {
	if (month === 2) return year === null || isLeapYear(year) ? 29 : 28
	return [4, 6, 9, 11].includes(month) ? 30 : 31
}

function isLeapYear(year: number): boolean {
	return year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0)
}

function requiredText(value: unknown, field: string): string {
	if (typeof value !== "string") throw new Error(`${field} must be a string`)
	const trimmed = value.trim()
	if (!trimmed) throw new Error(`${field} is required`)
	return trimmed
}

function requiredId(value: number): number {
	if (!Number.isInteger(value) || value < 1) throw new Error("id must be a positive integer")
	return value
}

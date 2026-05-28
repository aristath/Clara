import Database from "better-sqlite3"
import type { Database as DatabaseType } from "better-sqlite3"
import { mkdirSync } from "node:fs"
import { dirname, join } from "node:path"
import { RRule, type Options, type Weekday } from "rrule"
import { CLARA_DIR } from "../core/paths"

export const EVENT_DB_PATH = join(CLARA_DIR, "events.sqlite")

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

export interface EventItem {
	id: number
	title: string
	description: string
	allDay: boolean
	metadata: JsonObject
	at: JsonObject
	until: JsonObject | null
	recurrence: RecurrenceRule | null
}

export interface EventItemInput {
	title: string
	description?: string
	allDay?: boolean
	metadata?: JsonObject
	at: JsonObject
	until?: JsonObject | null
	recurrence?: JsonObject | null
}

export interface EventItemPatch {
	title?: string
	description?: string
	allDay?: boolean
	metadata?: JsonObject
	at?: JsonObject
	until?: JsonObject | null
	recurrence?: JsonObject | null
}

export interface EventOccurrence {
	itemId: number
	title: string
	description: string
	allDay: boolean
	metadata: JsonObject
	at: JsonObject
	until: JsonObject | null
	recurrence: RecurrenceRule | null
	recurring: boolean
}

interface EventItemRow {
	id: number
	title: string
	description: string
	all_day: number
	metadata: string
	at: string
	until: string | null
	recurrence: string | null
}

export interface EventHandle {
	db: DatabaseType
	createItem(input: EventItemInput): EventItem
	updateItem(id: number, patch: EventItemPatch): EventItem | null
	deleteItem(id: number): boolean
	getItem(id: number): EventItem | null
	queryItems(input: { query?: string; limit?: number }): EventItem[]
	listOccurrences(input: { query?: string; from: JsonObject; to: JsonObject; limit?: number }): EventOccurrence[]
}

export function createEventDb(path = EVENT_DB_PATH): EventHandle {
	if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true })
	const db = new Database(path)
	initializeEventSchema(db)
	return buildEventHandle(db)
}

let eventHandle: EventHandle | null = null

export function getEventHandle(): EventHandle {
	if (!eventHandle) eventHandle = createEventDb()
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
	    until JSON CHECK (until IS NULL OR json_valid(until)),
	    recurrence JSON CHECK (recurrence IS NULL OR json_valid(recurrence))
	  )
	`)
}

function buildEventHandle(db: DatabaseType): EventHandle {
	const insertItem = db.prepare(`
	  INSERT INTO event_items (title, description, all_day, metadata, at, until, recurrence)
	  VALUES (@title, @description, @allDay, @metadata, @at, @until, @recurrence)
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
	      until = @until,
	      recurrence = @recurrence
	  WHERE id = @id
	  RETURNING *
	`)
	const deleteItem = db.prepare(`DELETE FROM event_items WHERE id = ?`)
	const listItems = db.prepare(`
	  SELECT *
	  FROM event_items
	  ORDER BY id ASC
	`)

	return {
		db,
		createItem(input) {
			const stored = storedItem(input)
			const row = insertItem.get(stored) as EventItemRow
			return mapEventItem(row)
		},
		updateItem(id, patch) {
			const currentRow = getItem.get(requiredId(id)) as EventItemRow | undefined
			if (!currentRow) return null
			const current = mapEventItem(currentRow)
			const stored = storedItem({
				title: Object.hasOwn(patch, "title") ? patch.title ?? "" : current.title,
				description: Object.hasOwn(patch, "description") ? patch.description ?? "" : current.description,
				allDay: Object.hasOwn(patch, "allDay") ? patch.allDay : current.allDay,
				metadata: Object.hasOwn(patch, "metadata") ? patch.metadata : current.metadata,
				at: Object.hasOwn(patch, "at") ? patch.at as JsonObject : current.at,
				until: Object.hasOwn(patch, "until") ? patch.until : current.until,
				recurrence: Object.hasOwn(patch, "recurrence") ? patch.recurrence : current.recurrence,
			})
			const row = updateItem.get({ id, ...stored }) as EventItemRow
			return mapEventItem(row)
		},
		deleteItem(id) {
			return deleteItem.run(requiredId(id)).changes > 0
		},
		getItem(id) {
			const row = getItem.get(requiredId(id)) as EventItemRow | undefined
			return row ? mapEventItem(row) : null
		},
		queryItems(input) {
			const query = typeof input.query === "string" ? input.query.trim() : ""
			const limit = boundedLimit(input.limit)
			return (listItems.all() as EventItemRow[])
				.map(mapEventItem)
				.filter((item) => !query || itemMatchesQuery(item, query))
				.slice(0, limit)
		},
		listOccurrences(input) {
			const query = typeof input.query === "string" ? input.query.trim() : ""
			const range = normalizedQueryRange(input.from, input.to)
			const limit = boundedLimit(input.limit)
			return (listItems.all() as EventItemRow[])
				.map(mapEventItem)
				.filter((item) => !query || itemMatchesQuery(item, query))
				.flatMap((item) => expandOccurrences(item, range, limit))
				.sort((a, b) => compareDateObjects(a.at, b.at) || a.itemId - b.itemId)
				.slice(0, limit)
		},
	}
}

function storedItem(input: EventItemInput) {
	const title = requiredText(input.title, "title")
	const description = typeof input.description === "string" ? input.description : ""
	const allDay = input.allDay === true ? 1 : 0
	validateDateObject(input.at, "at")
	if (input.until !== undefined && input.until !== null) validateDateObject(input.until, "until")
	const recurrenceRule = input.recurrence === undefined || input.recurrence === null
		? null
		: normalizeRecurrenceRule(input.recurrence)
	validateUntilRelation(input.at, input.until ?? null)
	validateRecurrenceAnchor(input.at, recurrenceRule)
	const metadata = encodeJsonObject(input.metadata ?? {}, "metadata")
	const at = encodeJsonObject(input.at, "at")
	const until = input.until === undefined || input.until === null ? null : encodeJsonObject(input.until, "until")
	const recurrence = recurrenceRule === null ? null : encodeRecurrence(recurrenceRule)
	return {
		title,
		description,
		allDay,
		metadata,
		at,
		until,
		recurrence,
	}
}

function expandOccurrences(item: EventItem, range: { fromMs: number; toMs: number }, limit: number): EventOccurrence[] {
	if (!item.recurrence) {
		return itemOverlapsRange(item, range) ? [occurrenceFromItem(item, item.at, item.until, false)] : []
	}

	const dtstart = recurrenceStartDate(item.at, range.fromMs)
	const durationMs = occurrenceDurationMs(item, dtstart.getTime())
	const searchFrom = new Date(range.fromMs - durationMs)
	const searchTo = new Date(range.toMs)
	const dates = recurrenceRuleForItem(item.recurrence, dtstart).between(searchFrom, searchTo, true, (_date, index) => index < limit)

	return dates
		.map((date) => {
			const at = dateToObject(date.getTime(), item.at)
			const until = item.until === null ? null : dateToObject(date.getTime() + durationMs, item.until)
			return occurrenceFromItem(item, at, until, true)
		})
		.filter((occurrence) => {
			const atMs = dateObjectToMs(occurrence.at, "at", "start")
			const untilMs = occurrence.until === null ? atMs : dateObjectToMs(occurrence.until, "until", "end")
			return atMs <= range.toMs && untilMs >= range.fromMs
		})
}

function occurrenceFromItem(item: EventItem, at: JsonObject, until: JsonObject | null, recurring: boolean): EventOccurrence {
	return {
		itemId: item.id,
		title: item.title,
		description: item.description,
		allDay: item.allDay,
		metadata: item.metadata,
		at,
		until,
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
		JSON.stringify(item.until),
		JSON.stringify(item.recurrence),
	].join(" ").toLocaleLowerCase()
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
		until: row.until === null ? null : JSON.parse(row.until) as JsonObject,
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

function normalizeRecurrenceRule(value: unknown): RecurrenceRule {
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
	if (rule.firstDayOfWeek !== undefined) normalized.firstDayOfWeek = weekdayCode(rule.firstDayOfWeek, "recurrence.firstDayOfWeek")
	if (rule.byDay !== undefined) normalized.byDay = nDayList(rule.byDay)
	if (rule.count !== undefined && rule.until !== undefined) throw new Error("recurrence must not include both count and until")
	if (rule.byMonth !== undefined) normalized.byMonth = monthList(rule.byMonth)
	if (rule.byMonthDay !== undefined) normalized.byMonthDay = integerList(rule.byMonthDay, "recurrence.byMonthDay", -31, 31, { disallowZero: true })
	if (rule.byYearDay !== undefined) normalized.byYearDay = integerList(rule.byYearDay, "recurrence.byYearDay", -366, 366, { disallowZero: true })
	if (rule.byWeekNo !== undefined) normalized.byWeekNo = integerList(rule.byWeekNo, "recurrence.byWeekNo", -53, 53, { disallowZero: true })
	if (rule.byHour !== undefined) normalized.byHour = integerList(rule.byHour, "recurrence.byHour", 0, 23)
	if (rule.byMinute !== undefined) normalized.byMinute = integerList(rule.byMinute, "recurrence.byMinute", 0, 59)
	if (rule.bySecond !== undefined) normalized.bySecond = integerList(rule.bySecond, "recurrence.bySecond", 0, 60)
	if (rule.bySetPosition !== undefined) normalized.bySetPosition = integerList(rule.bySetPosition, "recurrence.bySetPosition", -366, 366, { disallowZero: true })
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

function normalizedQueryRange(from: JsonObject, to: JsonObject): { fromMs: number; toMs: number } {
	const fromMs = dateObjectToMs(from, "from", "start")
	const toMs = dateObjectToMs(to, "to", "end")
	if (toMs < fromMs) throw new Error("to must be greater than or equal to from")
	return { fromMs, toMs }
}

function itemOverlapsRange(item: EventItem, range: { fromMs: number; toMs: number }): boolean {
	const atMs = dateObjectToMs(item.at, "at", "start", { allowPartial: true })
	if (atMs === null) return false
	const untilMs = item.until === null ? atMs : dateObjectToMs(item.until, "until", "end", { allowPartial: true })
	if (untilMs === null) return false
	return atMs <= range.toMs && untilMs >= range.fromMs
}

function recurrenceStartDate(at: JsonObject, rangeFromMs: number): Date {
	const rangeFrom = new Date(rangeFromMs)
	const defaults = {
		year: rangeFrom.getUTCFullYear(),
		month: rangeFrom.getUTCMonth() + 1,
		day: rangeFrom.getUTCDate(),
	}
	return new Date(dateObjectToMs(at, "at", "start", { defaults }))
}

function occurrenceDurationMs(item: EventItem, atMs: number): number {
	if (item.until === null) return 0
	const atDate = new Date(atMs)
	const defaults = {
		year: atDate.getUTCFullYear(),
		month: atDate.getUTCMonth() + 1,
		day: atDate.getUTCDate(),
	}
	const untilMs = dateObjectToMs(item.until, "until", "end", { defaults })
	if (untilMs < atMs) throw new Error("until must be greater than or equal to at")
	return untilMs - atMs
}

function recurrenceRuleForItem(rule: RecurrenceRule, dtstart: Date): RRule {
	const options: Partial<Options> = {
		freq: frequencyToRRule(rule.frequency),
		dtstart,
		interval: rule.interval ?? 1,
	}
	if (rule.firstDayOfWeek) options.wkst = dayToRRule(rule.firstDayOfWeek)
	if (rule.byDay) options.byweekday = rule.byDay.map((day) => {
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

function dateToObject(ms: number, template: JsonObject): JsonObject {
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
		if (Object.hasOwn(template, "millisecond") || date.getUTCMilliseconds() !== 0) value.millisecond = date.getUTCMilliseconds()
	}
	return value
}

function hasTimeParts(value: JsonObject): boolean {
	return ["hour", "minute", "second", "millisecond"].some((part) => Object.hasOwn(value, part))
}

function compareDateObjects(a: JsonObject, b: JsonObject): number {
	return dateObjectToMs(a, "at", "start") - dateObjectToMs(b, "at", "start")
}

function dateObjectToMs(
	value: JsonObject,
	field: string,
	boundary: "start" | "end",
): number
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
	return date.getTime()
}

function validateDateObject(value: JsonObject, field: string): void {
	if (typeof value !== "object" || value === null || Array.isArray(value)) throw new Error(`${field} must be an object`)
	const year = optionalIntegerPart(value.year, `${field}.year`, 1, 9999)
	const month = optionalIntegerPart(value.month, `${field}.month`, 1, 12)
	const day = optionalIntegerPart(value.day, `${field}.day`, 1, 31)
	optionalIntegerPart(value.hour, `${field}.hour`, 0, 23)
	optionalIntegerPart(value.minute, `${field}.minute`, 0, 59)
	optionalIntegerPart(value.second, `${field}.second`, 0, 59)
	optionalIntegerPart(value.millisecond, `${field}.millisecond`, 0, 999)

	if (month !== null && day !== null && day > maxMonthDay(month, year)) {
		throw new Error(`${field} has invalid date parts`)
	}
	if (year !== null && month !== null && day !== null) {
		dateObjectToMs(value, field, "start")
	}
}

function validateUntilRelation(at: JsonObject, until: JsonObject | null): void {
	if (until === null) return
	const atMs = dateObjectToMs(at, "at", "start", { allowPartial: true })
	if (atMs === null) return
	const atDate = new Date(atMs)
	const untilMs = dateObjectToMs(until, "until", "start", {
		defaults: {
			year: atDate.getUTCFullYear(),
			month: atDate.getUTCMonth() + 1,
			day: atDate.getUTCDate(),
		},
	})
	if (untilMs < atMs) throw new Error("until must be greater than or equal to at")
}

function validateRecurrenceAnchor(at: JsonObject, recurrence: RecurrenceRule | null): void {
	if (recurrence === null || hasFullDate(at)) return
	if (isSimpleYearlyPartialDateRule(at, recurrence)) return
	throw new Error("recurrence requires at.year, at.month, and at.day unless it is a simple yearly month/day rule")
}

function isSimpleYearlyPartialDateRule(at: JsonObject, recurrence: RecurrenceRule): boolean {
	return integerPart(at.month) !== null &&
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
			normalized.nthOfPeriod = integerInRange(day.nthOfPeriod, "recurrence.byDay.nthOfPeriod", -53, 53, { disallowZero: true })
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

function integerList(value: unknown, field: string, min: number, max: number, options: { disallowZero?: boolean } = {}): number[] {
	if (!Array.isArray(value) || value.length === 0) throw new Error(`${field} must be a non-empty array`)
	return value.map((entry) => integerInRange(entry, field, min, max, options))
}

function integerInRange(value: unknown, field: string, min: number, max: number, options: { disallowZero?: boolean } = {}): number {
	if (typeof value !== "number" || !Number.isInteger(value) || value < min || value > max || (options.disallowZero && value === 0)) {
		throw new Error(`${field} must contain integers from ${min} to ${max}${options.disallowZero ? ", excluding 0" : ""}`)
	}
	return value
}

function positiveInteger(value: unknown, field: string): number {
	if (typeof value !== "number" || !Number.isInteger(value) || value < 1) throw new Error(`${field} must be a positive integer`)
	return value
}

function weekdayCode(value: unknown, field: string): WeekdayCode {
	const days: WeekdayCode[] = ["mo", "tu", "we", "th", "fr", "sa", "su"]
	if (typeof value !== "string" || !days.includes(value as WeekdayCode)) throw new Error(`${field} must be a weekday code`)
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
	return dateObjectToMs({
		year: Number(year),
		month: Number(month),
		day: Number(day),
		hour: Number(hour),
		minute: Number(minute),
		second: second === undefined ? 0 : Number(second),
	}, "recurrence.until", "start")
}

function integerPart(value: unknown): number | null {
	return Number.isInteger(value) ? value as number : null
}

function optionalIntegerPart(value: unknown, field: string, min: number, max: number): number | null {
	if (value === undefined || value === null) return null
	if (typeof value !== "number" || !Number.isInteger(value) || value < min || value > max) {
		throw new Error(`${field} must be an integer from ${min} to ${max}`)
	}
	return value
}

function maxMonthDay(month: number, year: number | null): number {
	if (month === 2) return year !== null && isLeapYear(year) ? 29 : 29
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

function boundedLimit(value: number | undefined): number {
	if (value === undefined || !Number.isFinite(value)) return 100
	return Math.max(1, Math.min(500, Math.floor(value)))
}

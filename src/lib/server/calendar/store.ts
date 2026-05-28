import Database from "better-sqlite3"
import type { Database as DatabaseType } from "better-sqlite3"
import { mkdirSync } from "node:fs"
import { dirname, join } from "node:path"
import rrulePkg from "rrule"
import { CLARA_DIR } from "../core/paths"
import { normalizeEpochTimestampMs } from "../core/time"

const { rrulestr } = rrulePkg as unknown as typeof import("rrule")

export const CALENDAR_DB_PATH = join(CLARA_DIR, "calendar.sqlite")

export interface CalendarItem {
	id: number
	title: string
	description: string
	allDay: boolean
	metadata: Record<string, unknown>
	startTime: number
	endTime: number | null
	recurrence: string | null
}

export interface CalendarItemInput {
	title: string
	description?: string
	allDay?: boolean
	metadata?: Record<string, unknown>
	startTime: number
	endTime?: number | null
	recurrence?: string | null
}

export interface CalendarItemPatch {
	title?: string
	description?: string
	allDay?: boolean
	metadata?: Record<string, unknown>
	startTime?: number
	endTime?: number | null
	recurrence?: string | null
}

export interface CalendarOccurrence {
	itemId: number
	title: string
	description: string
	allDay: boolean
	metadata: Record<string, unknown>
	startTime: number
	endTime: number | null
	recurrence: string | null
	recurring: boolean
}

interface CalendarItemRow {
	id: number
	title: string
	description: string
	all_day: number
	metadata_json: string
	start_time: number
	end_time: number | null
	recurrence: string | null
}

export interface CalendarHandle {
	db: DatabaseType
	createItem(input: CalendarItemInput): CalendarItem
	updateItem(id: number, patch: CalendarItemPatch): CalendarItem | null
	deleteItem(id: number): boolean
	getItem(id: number): CalendarItem | null
	queryItems(input: { query: string; limit?: number }): CalendarItem[]
	listOccurrences(input: { fromTime: number; toTime: number; limit?: number }): CalendarOccurrence[]
}

export function createCalendarDb(path = CALENDAR_DB_PATH): CalendarHandle {
	if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true })
	const db = new Database(path)
	initializeCalendarSchema(db)
	return buildCalendarHandle(db)
}

let calendarHandle: CalendarHandle | null = null

export function getCalendarHandle(): CalendarHandle {
	if (!calendarHandle) calendarHandle = createCalendarDb()
	return calendarHandle
}

export function __setCalendarHandleForTests(handle: CalendarHandle | null): void {
	calendarHandle = handle
}

function initializeCalendarSchema(db: DatabaseType): void {
	db.pragma("journal_mode = WAL")
	db.pragma("foreign_keys = ON")
	db.exec(`
	  CREATE TABLE IF NOT EXISTS calendar_items (
	    id INTEGER PRIMARY KEY AUTOINCREMENT,
	    title TEXT NOT NULL,
	    description TEXT NOT NULL DEFAULT '',
	    all_day INTEGER NOT NULL DEFAULT 0 CHECK (all_day IN (0, 1)),
	    metadata_json TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(metadata_json)),
	    start_time INTEGER NOT NULL,
	    end_time INTEGER CHECK (end_time IS NULL OR end_time >= start_time),
	    recurrence TEXT
	  )
	`)
	db.exec(`
	  CREATE INDEX IF NOT EXISTS calendar_items_start_time_idx
	  ON calendar_items(start_time)
	`)
}

function buildCalendarHandle(db: DatabaseType): CalendarHandle {
	const insertItem = db.prepare(`
	  INSERT INTO calendar_items (title, description, all_day, metadata_json, start_time, end_time, recurrence)
	  VALUES (@title, @description, @allDay, @metadataJson, @startTime, @endTime, @recurrence)
	  RETURNING *
	`)
	const getItem = db.prepare(`SELECT * FROM calendar_items WHERE id = ?`)
	const updateItem = db.prepare(`
	  UPDATE calendar_items
	  SET title = @title,
	      description = @description,
	      all_day = @allDay,
	      metadata_json = @metadataJson,
	      start_time = @startTime,
	      end_time = @endTime,
	      recurrence = @recurrence
	  WHERE id = @id
	  RETURNING *
	`)
	const deleteItem = db.prepare(`DELETE FROM calendar_items WHERE id = ?`)
	const listItems = db.prepare(`
	  SELECT *
	  FROM calendar_items
	  ORDER BY start_time ASC, id ASC
	`)
	const listCandidates = db.prepare(`
	  SELECT *
	  FROM calendar_items
	  WHERE (
	    recurrence IS NOT NULL
	    AND start_time <= @toTime
	  ) OR (
	    recurrence IS NULL
	    AND start_time <= @toTime
	    AND COALESCE(end_time, start_time) >= @fromTime
	  )
	  ORDER BY start_time ASC, id ASC
	`)

	return {
		db,
		createItem(input) {
			const stored = storedItem(input)
			const row = insertItem.get(stored) as CalendarItemRow
			return mapCalendarItem(row)
		},
		updateItem(id, patch) {
			const currentRow = getItem.get(requiredId(id)) as CalendarItemRow | undefined
			if (!currentRow) return null
			const current = mapCalendarItem(currentRow)
			const stored = storedItem({
				title: Object.hasOwn(patch, "title") ? patch.title ?? "" : current.title,
				description: Object.hasOwn(patch, "description") ? patch.description ?? "" : current.description,
				allDay: Object.hasOwn(patch, "allDay") ? patch.allDay : current.allDay,
				metadata: Object.hasOwn(patch, "metadata") ? patch.metadata : current.metadata,
				startTime: Object.hasOwn(patch, "startTime") ? patch.startTime as number : current.startTime,
				endTime: Object.hasOwn(patch, "endTime") ? patch.endTime : current.endTime,
				recurrence: Object.hasOwn(patch, "recurrence") ? patch.recurrence : current.recurrence,
			})
			const row = updateItem.get({ id, ...stored }) as CalendarItemRow
			return mapCalendarItem(row)
		},
		deleteItem(id) {
			return deleteItem.run(requiredId(id)).changes > 0
		},
		getItem(id) {
			const row = getItem.get(requiredId(id)) as CalendarItemRow | undefined
			return row ? mapCalendarItem(row) : null
		},
		queryItems(input) {
			const query = requiredText(input.query, "query")
			const limit = boundedLimit(input.limit)
			return (listItems.all() as CalendarItemRow[])
				.map(mapCalendarItem)
				.filter((item) => itemMatchesQuery(item, query))
				.slice(0, limit)
		},
		listOccurrences(input) {
			const fromTime = normalizeEpochTimestampMs(input.fromTime, "fromTime")
			const toTime = normalizeEpochTimestampMs(input.toTime, "toTime")
			if (toTime < fromTime) throw new Error("toTime must be greater than or equal to fromTime")
			const limit = boundedLimit(input.limit)
			const rows = listCandidates.all({ fromTime, toTime }) as CalendarItemRow[]
			const occurrences = rows.flatMap((row) => expandOccurrences(mapCalendarItem(row), fromTime, toTime))
			return occurrences
				.sort((a, b) => a.startTime - b.startTime || a.itemId - b.itemId)
				.slice(0, limit)
		},
	}
}

function storedItem(input: CalendarItemInput) {
	const title = requiredText(input.title, "title")
	const description = typeof input.description === "string" ? input.description : ""
	const allDay = input.allDay === true ? 1 : 0
	const metadataJson = encodeMetadata(input.metadata)
	const startTime = normalizeEpochTimestampMs(input.startTime, "startTime")
	const endTime = input.endTime === undefined || input.endTime === null
		? null
		: normalizeEpochTimestampMs(input.endTime, "endTime")
	if (endTime !== null && endTime < startTime) throw new Error("endTime must be greater than or equal to startTime")
	const recurrence = normalizeRecurrence(input.recurrence, startTime)
	return {
		title,
		description,
		allDay,
		metadataJson,
		startTime,
		endTime,
		recurrence,
	}
}

function expandOccurrences(item: CalendarItem, fromTime: number, toTime: number): CalendarOccurrence[] {
	if (!item.recurrence) {
		return overlaps(item.startTime, item.endTime, fromTime, toTime)
			? [occurrenceFromItem(item, item.startTime)]
			: []
	}
	const duration = item.endTime === null ? 0 : item.endTime - item.startTime
	const queryFrom = new Date(Math.max(0, fromTime - duration))
	const dates = rrulestr(item.recurrence, { dtstart: new Date(item.startTime) }).between(queryFrom, new Date(toTime), true)
	return dates
		.map((date) => occurrenceFromItem(item, date.getTime()))
		.filter((occurrence) => overlaps(occurrence.startTime, occurrence.endTime, fromTime, toTime))
}

function occurrenceFromItem(item: CalendarItem, startTime: number): CalendarOccurrence {
	const duration = item.endTime === null ? null : item.endTime - item.startTime
	return {
		itemId: item.id,
		title: item.title,
		description: item.description,
		allDay: item.allDay,
		metadata: item.metadata,
		startTime,
		endTime: duration === null ? null : startTime + duration,
		recurrence: item.recurrence,
		recurring: item.recurrence !== null,
	}
}

function overlaps(startTime: number, endTime: number | null, fromTime: number, toTime: number): boolean {
	return startTime <= toTime && (endTime ?? startTime) >= fromTime
}

export function itemMatchesQuery(item: CalendarItem, query: string): boolean {
	const needles = queryTokens(query)
	if (!needles.length) return true
	const haystack = [
		item.title,
		item.description,
		JSON.stringify(item.metadata),
	].join(" ").toLocaleLowerCase()
	return needles.every((needle) => haystack.includes(needle))
}

function queryTokens(query: string): string[] {
	return query
		.toLocaleLowerCase()
		.split(/[^a-z0-9]+/i)
		.map((token) => token.trim())
		.filter(Boolean)
}

function normalizeRecurrence(value: string | null | undefined, startTime: number): string | null {
	if (value === undefined || value === null) return null
	if (typeof value !== "string") throw new Error("recurrence must be a string")
	const trimmed = value.trim()
	if (!trimmed) return null
	if (trimmed.includes("\n")) throw new Error("recurrence must be one RRULE line")
	const recurrence = trimmed.toUpperCase().startsWith("RRULE:") ? trimmed.slice(6).trim() : trimmed
	if (!recurrence.split(";").some((part) => part.trim().toUpperCase().startsWith("FREQ="))) {
		throw new Error("recurrence must be an RRULE with FREQ")
	}
	rrulestr(recurrence, { dtstart: new Date(startTime) })
	return recurrence
}

function mapCalendarItem(row: CalendarItemRow): CalendarItem {
	return {
		id: row.id,
		title: row.title,
		description: row.description,
		allDay: row.all_day === 1,
		metadata: JSON.parse(row.metadata_json) as Record<string, unknown>,
		startTime: row.start_time,
		endTime: row.end_time,
		recurrence: row.recurrence,
	}
}

function encodeMetadata(value: Record<string, unknown> | undefined): string {
	if (value === undefined) return "{}"
	if (typeof value !== "object" || value === null || Array.isArray(value)) {
		throw new Error("metadata must be an object")
	}
	return JSON.stringify(value)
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

import { Circle, CircleCheck, Pencil, Plus, RefreshCw, Trash2 } from "lucide-react"
import { FormEvent, useState } from "react"
import type { CalendarEntry, CalendarEventInput, EventDateParts } from "@clara/shared"
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query"
import { clara } from "../client"
import { ErrorPane, LoadingPane } from "../components/DataState"
import { DATE_LOCALE, timeFormat as TIME_FORMAT } from "../format"
import { Button, Checkbox, IconButton, Select, Sheet, Text, Textarea, TextInput } from "../ui"
import {
	hasAdvancedRecurrence,
	RECURRENCE_OPTIONS,
	recurrenceChoice,
	recurrencePayload,
	REMINDER_OPTIONS,
	type RecurrenceChoice,
} from "./schedule"
import "./calendar.css"

const CALENDAR_KEY = ["calendar"] as const
const DAY_MS = 24 * 60 * 60 * 1000
const LOCAL_TIME_ZONE = Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC"

type RecurrenceEnd = "forever" | "count" | "until"

function calendarWindow(): { from: number; to: number } {
	const now = new Date()
	return {
		from: new Date(now.getFullYear() - 1, now.getMonth(), now.getDate()).getTime(),
		to: new Date(now.getFullYear() + 2, now.getMonth(), now.getDate() + 1).getTime(),
	}
}

function metadataString(metadata: Record<string, unknown>, field: string): string {
	return typeof metadata[field] === "string" ? metadata[field] : ""
}

function metadataNumber(metadata: Record<string, unknown>, field: string): number | null {
	return typeof metadata[field] === "number" && Number.isFinite(metadata[field]) ? metadata[field] : null
}

export function eventMetadataPayload(
	metadata: Record<string, unknown>,
	location: string,
	reminderInput: string,
): Record<string, unknown> {
	const next = { ...metadata }
	delete next.location
	delete next.reminderMinutesBefore
	delete next.calendarRemindersDisabled
	if (location.trim()) next.location = location.trim()
	if (reminderInput !== "off") next.reminderMinutesBefore = Number(reminderInput)
	else if (metadataNumber(metadata, "reminderMinutesBefore") !== null) next.calendarRemindersDisabled = true
	return next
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

function pad(value: number): string {
	return String(value).padStart(2, "0")
}

function atToDateInput(at: EventDateParts): string {
	return `${at.year}-${pad(at.month)}-${pad(at.day)}`
}

function atToInput(at: EventDateParts, allDay = false): string {
	const date = atToDateInput(at)
	return allDay ? date : `${date}T${pad(at.hour ?? 0)}:${pad(at.minute ?? 0)}`
}

function dateToInput(date: Date, allDay: boolean): string {
	const datePart = `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`
	return allDay ? datePart : `${datePart}T${pad(date.getHours())}:${pad(date.getMinutes())}`
}

function inputToAt(value: string, allDay: boolean): EventDateParts | null {
	if (allDay) {
		const match = /^(\d{4})-(\d{2})-(\d{2})(?:T\d{2}:\d{2})?$/.exec(value)
		if (!match) return null
		return { year: +match[1], month: +match[2], day: +match[3] }
	}
	const match = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})$/.exec(value)
	if (!match) return null
	return { year: +match[1], month: +match[2], day: +match[3], hour: +match[4], minute: +match[5] }
}

function inputToDate(value: string, allDay: boolean): Date | null {
	const at = inputToAt(value, allDay)
	return at ? dateFromAt(at) : null
}

function validTimeZone(value: string): boolean {
	try {
		new Intl.DateTimeFormat("en", { timeZone: value }).format(0)
		return true
	} catch {
		return false
	}
}

function dateFromAt(at: EventDateParts): Date {
	return new Date(at.year, at.month - 1, at.day, at.hour ?? 0, at.minute ?? 0, at.second ?? 0)
}

function dateKey(date: Date): string {
	return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`
}

function startOfDay(date: Date): Date {
	const copy = new Date(date)
	copy.setHours(0, 0, 0, 0)
	return copy
}

function addHours(date: Date, hours: number): Date {
	const copy = new Date(date)
	copy.setHours(copy.getHours() + hours)
	return copy
}

function isSameDay(a: Date, b: Date): boolean {
	return dateKey(a) === dateKey(b)
}

function compareAt(a: EventDateParts, b: EventDateParts): number {
	return (
		a.year - b.year ||
		a.month - b.month ||
		a.day - b.day ||
		(a.hour ?? 0) - (b.hour ?? 0) ||
		(a.minute ?? 0) - (b.minute ?? 0)
	)
}

function parseDuration(value: string): DurationParts {
	const match = /^P(?:(\d+)Y)?(?:(\d+)M)?(?:(\d+)W)?(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?)?$/i.exec(
		value.trim(),
	)
	if (!match) return { years: 0, months: 0, weeks: 0, days: 0, hours: 0, minutes: 0, seconds: 0 }
	const [, years, months, weeks, days, hours, minutes, seconds] = match
	return {
		years: years ? Number(years) : 0,
		months: months ? Number(months) : 0,
		weeks: weeks ? Number(weeks) : 0,
		days: days ? Number(days) : 0,
		hours: hours ? Number(hours) : 0,
		minutes: minutes ? Number(minutes) : 0,
		seconds: seconds ? Number(seconds) : 0,
	}
}

function addDuration(date: Date, duration: string): Date {
	const parts = parseDuration(duration)
	const result = new Date(date.getTime())
	result.setFullYear(result.getFullYear() + parts.years)
	result.setMonth(result.getMonth() + parts.months)
	result.setDate(result.getDate() + parts.weeks * 7 + parts.days)
	result.setHours(result.getHours() + parts.hours)
	result.setMinutes(result.getMinutes() + parts.minutes)
	result.setSeconds(result.getSeconds() + parts.seconds)
	return result
}

function effectiveDuration(event: CalendarEntry): string {
	return event.allDay && event.duration === "PT0S" ? "P1D" : event.duration
}

function eventEndExclusive(event: CalendarEntry): Date {
	return addDuration(dateFromAt(event.at), effectiveDuration(event))
}

function eventVisibleEndDate(event: CalendarEntry): Date {
	const start = dateFromAt(event.at)
	const end = eventEndExclusive(event)
	if (end.getTime() <= start.getTime()) return start
	return new Date(end.getTime() - 1)
}

function eventSpansMultipleDays(event: CalendarEntry): boolean {
	return !isSameDay(dateFromAt(event.at), eventVisibleEndDate(event))
}

function eventEndInput(event: CalendarEntry): string {
	return event.allDay ? dateToInput(eventVisibleEndDate(event), true) : dateToInput(eventEndExclusive(event), false)
}

function durationFromInputs(startInput: string, endInput: string, allDay: boolean): string | null {
	const start = inputToDate(startInput, allDay)
	const end = inputToDate(endInput, allDay)
	if (!start || !end) return null
	if (allDay) {
		const startDay = startOfDay(start)
		const endDay = startOfDay(end)
		if (endDay.getTime() < startDay.getTime()) return null
		const days = Math.round((endDay.getTime() - startDay.getTime()) / DAY_MS) + 1
		return days <= 1 ? "PT0S" : `P${days}D`
	}
	const ms = end.getTime() - start.getTime()
	if (ms < 0) return null
	return durationFromMilliseconds(ms)
}

function durationFromMilliseconds(ms: number): string {
	if (ms <= 0) return "PT0S"
	let remaining = Math.floor(ms / 1000)
	const days = Math.floor(remaining / 86400)
	remaining -= days * 86400
	const hours = Math.floor(remaining / 3600)
	remaining -= hours * 3600
	const minutes = Math.floor(remaining / 60)
	const seconds = remaining - minutes * 60
	const datePart = days ? `${days}D` : ""
	const timePart = [hours ? `${hours}H` : "", minutes ? `${minutes}M` : "", seconds ? `${seconds}S` : ""].join("")
	return `P${datePart}${timePart ? `T${timePart}` : ""}`
}

function defaultEndInputForStart(value: string, allDay: boolean): string {
	const start = inputToDate(value, allDay)
	if (!start) return ""
	return dateToInput(allDay ? start : addHours(start, 1), allDay)
}

function formatEventRange(event: CalendarEntry): string {
	const start = dateFromAt(event.at)
	const end = eventEndExclusive(event)
	const visibleEnd = eventVisibleEndDate(event)
	if (Number.isNaN(start.getTime()) || Number.isNaN(end.getTime())) return atToInput(event.at, event.allDay)

	const dayFmt = { weekday: "short", year: "numeric", month: "short", day: "numeric" } as const
	if (event.allDay) {
		const startLabel = start.toLocaleDateString(DATE_LOCALE, dayFmt)
		const endLabel = visibleEnd.toLocaleDateString(DATE_LOCALE, dayFmt)
		return isSameDay(start, visibleEnd) ? startLabel : `${startLabel} - ${endLabel}`
	}
	const startDay = start.toLocaleDateString(DATE_LOCALE, dayFmt)
	if (end.getTime() === start.getTime()) return `${startDay}, ${TIME_FORMAT.format(start)}`
	if (isSameDay(start, end)) return `${startDay}, ${TIME_FORMAT.format(start)} - ${TIME_FORMAT.format(end)}`
	const endDay = end.toLocaleDateString(DATE_LOCALE, dayFmt)
	return `${startDay}, ${TIME_FORMAT.format(start)} - ${endDay}, ${TIME_FORMAT.format(end)}`
}

function formatAgendaTime(event: CalendarEntry): string {
	const start = dateFromAt(event.at)
	const end = eventEndExclusive(event)
	if (event.allDay) return eventSpansMultipleDays(event) ? formatEventRange(event) : "All day"
	if (!isSameDay(start, end)) return formatEventRange(event)
	const range =
		end.getTime() === start.getTime()
			? TIME_FORMAT.format(start)
			: `${TIME_FORMAT.format(start)} – ${TIME_FORMAT.format(end)}`
	return event.at.timeZone && event.at.timeZone !== LOCAL_TIME_ZONE ? `${range} · ${event.at.timeZone}` : range
}

function reminderLabel(minutes: number): string {
	if (minutes === 0) return "Reminder at start"
	if (minutes === 60) return "Reminder 1 hour before"
	if (minutes === 1440) return "Reminder 1 day before"
	return `Reminder ${minutes} minutes before`
}

function groupEventsByStartDay(events: CalendarEntry[]): [string, CalendarEntry[]][] {
	const grouped = new Map<string, CalendarEntry[]>()
	for (const event of events) {
		const key = dateKey(dateFromAt(event.at))
		grouped.set(key, [...(grouped.get(key) ?? []), event])
	}
	return Array.from(grouped.entries())
}

export function CalendarView() {
	const queryClient = useQueryClient()
	const [range] = useState(calendarWindow)
	const calendarQuery = useQuery({
		queryKey: [...CALENDAR_KEY, range.from, range.to],
		queryFn: () => clara.calendar.list(range),
		refetchInterval: (query) => (query.state.data?.warnings?.length ? 3000 : false),
	})

	const [editingId, setEditingId] = useState<number | null>(null)
	const [title, setTitle] = useState("")
	const [description, setDescription] = useState("")
	const [atInput, setAtInput] = useState("")
	const [endInput, setEndInput] = useState("")
	const [allDay, setAllDay] = useState(false)
	const [timeZone, setTimeZone] = useState(LOCAL_TIME_ZONE)
	const [location, setLocation] = useState("")
	const [metadata, setMetadata] = useState<Record<string, unknown>>({})
	const [reminderInput, setReminderInput] = useState("off")
	const [recurrence, setRecurrence] = useState<RecurrenceChoice>("none")
	const [recurrenceInterval, setRecurrenceInterval] = useState("1")
	const [recurrenceEnd, setRecurrenceEnd] = useState<RecurrenceEnd>("forever")
	const [recurrenceCount, setRecurrenceCount] = useState("")
	const [recurrenceUntil, setRecurrenceUntil] = useState("")
	const [originalRecurrence, setOriginalRecurrence] = useState<Record<string, unknown> | null>(null)
	const [editingRecurring, setEditingRecurring] = useState(false)
	const [notice, setNotice] = useState("")
	const [formOpen, setFormOpen] = useState(false)
	const [showPast, setShowPast] = useState(false)

	const invalidate = () => queryClient.invalidateQueries({ queryKey: CALENDAR_KEY })

	function startNew() {
		setEditingId(null)
		setTitle("")
		setDescription("")
		setAllDay(false)
		setTimeZone(LOCAL_TIME_ZONE)
		setLocation("")
		setMetadata({})
		setReminderInput("off")
		setRecurrence("none")
		setRecurrenceInterval("1")
		setRecurrenceEnd("forever")
		setRecurrenceCount("")
		setRecurrenceUntil("")
		setOriginalRecurrence(null)
		setEditingRecurring(false)
		const now = new Date()
		const start = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}T09:00`
		setAtInput(start)
		setEndInput(defaultEndInputForStart(start, false))
		setNotice("")
		setFormOpen(true)
	}

	function startEdit(event: CalendarEntry) {
		setEditingId(event.sourceId)
		setTitle(event.title)
		setDescription(event.description)
		const anchor = event.seriesAt ?? event.at
		const anchorEvent = { ...event, at: anchor }
		setAtInput(atToInput(anchor, event.allDay))
		setEndInput(eventEndInput(anchorEvent))
		setAllDay(event.allDay)
		setTimeZone(event.at.timeZone ?? LOCAL_TIME_ZONE)
		setLocation(metadataString(event.metadata, "location"))
		setMetadata(event.metadata)
		const reminder = metadataNumber(event.metadata, "reminderMinutesBefore")
		setReminderInput(reminder === null ? "off" : String(reminder))
		setRecurrence(event.recurring && event.recurrence === null ? "custom" : recurrenceChoice(event.recurrence))
		setRecurrenceInterval(String(typeof event.recurrence?.interval === "number" ? event.recurrence.interval : 1))
		const count = typeof event.recurrence?.count === "number" ? event.recurrence.count : null
		const until = typeof event.recurrence?.until === "string" ? event.recurrence.until : ""
		setRecurrenceEnd(count !== null ? "count" : until ? "until" : "forever")
		setRecurrenceCount(count === null ? "" : String(count))
		setRecurrenceUntil(until.slice(0, 16))
		setOriginalRecurrence(event.recurrence)
		setEditingRecurring(event.recurring)
		setNotice("")
		setFormOpen(true)
	}

	const saveMutation = useMutation({
		mutationFn: async () => {
			const at = inputToAt(atInput, allDay)
			const duration = durationFromInputs(atInput, endInput, allDay)
			if (!title.trim()) throw new Error("Title is required")
			if (!at) throw new Error(allDay ? "Pick a valid start date" : "Pick a valid start date and time")
			if (!validTimeZone(timeZone)) throw new Error("Choose a valid IANA time zone")
			if (duration === null)
				throw new Error(
					allDay
						? "Pick an end date on or after the start date"
						: "Pick an end date and time on or after the start",
				)
			const interval = Number(recurrenceInterval)
			if (recurrence !== "none" && recurrence !== "custom" && (!Number.isInteger(interval) || interval < 1))
				throw new Error("Repeat interval must be positive")
			const count = Number(recurrenceCount)
			if (recurrence !== "none" && recurrenceEnd === "count" && (!Number.isInteger(count) || count < 1))
				throw new Error("Occurrence count must be positive")
			if (recurrence !== "none" && recurrenceEnd === "until" && !inputToAt(recurrenceUntil, false))
				throw new Error("Choose a valid repeat end")
			const nextMetadata = eventMetadataPayload(metadata, location, reminderInput)
			const input: CalendarEventInput = {
				title: title.trim(),
				description: description.trim(),
				allDay,
				at: { ...at, timeZone },
				duration,
				metadata: nextMetadata,
				recurrence: recurrencePayload(
					recurrence,
					interval,
					recurrenceEnd === "count" ? count : null,
					originalRecurrence,
					recurrenceEnd === "until" ? recurrenceUntil : null,
				),
			}
			return editingId === null ? clara.events.create(input) : clara.events.update(editingId, input)
		},
		onSuccess: async () => {
			setNotice("")
			setFormOpen(false)
			await invalidate()
		},
		onError: (error) => setNotice(error instanceof Error ? error.message : String(error)),
	})

	const removeMutation = useMutation({
		mutationFn: (id: number) => clara.events.remove(id),
		onSuccess: async () => {
			setNotice("")
			setFormOpen(false)
			await invalidate()
		},
		onError: (error) => setNotice(error instanceof Error ? error.message : String(error)),
	})

	function requestDelete(id: number, title: string, recurring: boolean) {
		if (!window.confirm(`Delete ${recurring ? "the entire series" : `“${title}”`}?`)) return
		removeMutation.mutate(id)
	}

	const toggleTodoMutation = useMutation({
		mutationFn: (entry: CalendarEntry) => clara.todos.update(entry.sourceId, { done: !entry.done }),
		onSuccess: invalidate,
		onError: (error) => setNotice(error instanceof Error ? error.message : String(error)),
	})

	function updateAllDay(checked: boolean) {
		setAllDay(checked)
		setAtInput((current) => {
			if (!current) return current
			if (checked) return current.slice(0, 10)
			return current.includes("T") ? current : `${current}T09:00`
		})
		setEndInput((current) => {
			const fallback = current || atInput
			if (!fallback) return fallback
			if (checked) return fallback.slice(0, 10)
			return fallback.includes("T") ? fallback : `${fallback}T17:00`
		})
	}

	function updateStartInput(value: string) {
		setAtInput(value)
		setEndInput((current) => current || defaultEndInputForStart(value, allDay))
	}

	function submit(event: FormEvent) {
		event.preventDefault()
		saveMutation.mutate()
	}

	if (calendarQuery.isLoading) return <LoadingPane label="Loading calendar" />
	if (calendarQuery.isError)
		return <ErrorPane error={calendarQuery.error} onRetry={() => void calendarQuery.refetch()} />

	const events = [...(calendarQuery.data?.entries ?? [])].sort((a, b) => compareAt(a.at, b.at))
	const now = startOfDay(new Date())
	const upcoming = events.filter((event) => eventEndExclusive(event).getTime() > now.getTime())
	const past = events.filter((event) => eventEndExclusive(event).getTime() <= now.getTime())
	const advancedRecurrence = hasAdvancedRecurrence(originalRecurrence)
	const reminderOptions = REMINDER_OPTIONS.some((option) => option.value === reminderInput)
		? REMINDER_OPTIONS
		: [...REMINDER_OPTIONS, { value: reminderInput, label: reminderLabel(Number(reminderInput)) }]

	function renderDetails(event: CalendarEntry) {
		const eventLocation = metadataString(event.metadata, "location")
		const reminder = metadataNumber(event.metadata, "reminderMinutesBefore")
		return (
			<div className="calendar-details">
				<span>{formatAgendaTime(event)}</span>
				{event.kind === "todo" ? <span>{event.done ? "Completed todo" : "Todo"}</span> : null}
				{event.blocked ? <span className="calendar-warning">Blocked</span> : null}
				{event.recurring ? <span>Repeats</span> : null}
				{eventLocation ? <span>{eventLocation}</span> : null}
				{reminder !== null ? <span>{reminderLabel(reminder)}</span> : null}
			</div>
		)
	}

	function renderDayGroups(list: CalendarEntry[]) {
		return groupEventsByStartDay(list).map(([key, dayEvents]) => {
			const day = dateFromAt(dayEvents[0].at)
			return (
				<section className="calendar-agenda-day" key={key}>
					<div className="calendar-agenda-date">
						<span>{day.toLocaleDateString(DATE_LOCALE, { weekday: "short" })}</span>
						<strong>{day.getDate()}</strong>
						<span>{day.toLocaleDateString(DATE_LOCALE, { month: "short" })}</span>
					</div>
					<div className="calendar-agenda-events">
						{dayEvents.map((event) => (
							<div
								className={`calendar-agenda-event ${event.kind}${event.done ? " done" : ""}`}
								key={event.id}
							>
								{event.kind === "todo" ? (
									<IconButton
										aria-label={`${event.done ? "Reopen" : "Complete"} ${event.title}`}
										loading={toggleTodoMutation.isPending}
										disabled={event.blocked}
										onClick={() => toggleTodoMutation.mutate(event)}
									>
										{event.done ? <CircleCheck size={17} /> : <Circle size={17} />}
									</IconButton>
								) : null}
								<button
									type="button"
									className="calendar-agenda-main"
									disabled={event.kind === "todo" && event.blocked}
									onClick={() =>
										event.kind === "event" ? startEdit(event) : toggleTodoMutation.mutate(event)
									}
								>
									<Text weight={700} lineClamp={1}>
										{event.title}
									</Text>
									{renderDetails(event)}
									{event.description ? (
										<Text size="sm" tone="dimmed" className="calendar-agenda-note">
											{event.description}
										</Text>
									) : null}
								</button>
								{event.kind === "event" ? (
									<IconButton
										aria-label={`Delete ${event.title}`}
										tone="danger"
										loading={removeMutation.isPending}
										onClick={() => requestDelete(event.sourceId, event.title, event.recurring)}
									>
										<Trash2 size={15} />
									</IconButton>
								) : null}
							</div>
						))}
					</div>
				</section>
			)
		})
	}

	return (
		<div className="calendar-screen">
			<div className="calendar-head">
				<Text size="sm" tone="dimmed">
					Events and dated todos, together.
				</Text>
				<div className="calendar-head-actions">
					<IconButton aria-label="Refresh" onClick={() => void calendarQuery.refetch()}>
						<RefreshCw size={16} />
					</IconButton>
					<Button leftIcon={<Plus size={15} />} onClick={startNew}>
						New
					</Button>
				</div>
			</div>

			{calendarQuery.data?.warnings?.length ? (
				<div className="status-banner error" role="status">
					Some calendar data is temporarily unavailable. Your events are preserved; refresh to retry.
				</div>
			) : null}

			{calendarQuery.data?.truncated ? (
				<div className="status-banner error">This date range has more occurrences than can be shown.</div>
			) : null}

			{notice ? (
				<div
					className={
						notice.toLowerCase().includes("required") || notice.toLowerCase().includes("valid")
							? "status-banner error"
							: "status-banner"
					}
				>
					{notice}
				</div>
			) : null}

			<div className="calendar-agenda">
				{upcoming.length > 0 ? (
					renderDayGroups(upcoming)
				) : (
					<div className="empty-state">
						<Text weight={800}>Your calendar is clear</Text>
						<Text tone="dimmed" size="sm">
							Add an event when you need one.
						</Text>
					</div>
				)}

				{past.length > 0 ? (
					<div className="calendar-past">
						<Button variant="subtle" fullWidth onClick={() => setShowPast((value) => !value)}>
							{showPast
								? "Hide past items"
								: `Show ${past.length} past item${past.length === 1 ? "" : "s"}`}
						</Button>
						{showPast ? renderDayGroups(past) : null}
					</div>
				) : null}
			</div>

			<Sheet
				opened={formOpen}
				onClose={() => setFormOpen(false)}
				position="bottom"
				size="auto"
				title={editingId === null ? "New event" : editingRecurring ? "Edit series" : "Edit event"}
				withCloseButton
			>
				<form onSubmit={submit} className="calendar-form">
					<TextInput label="Title" value={title} onChange={setTitle} placeholder="Event title" required />
					<Textarea
						aria-label="Description"
						value={description}
						onChange={setDescription}
						autosize
						minRows={2}
					/>
					<TextInput label="Location" value={location} onChange={setLocation} placeholder="Optional" />
					<div className="calendar-form-row">
						<TextInput
							label={allDay ? "Start date" : "Starts"}
							type={allDay ? "date" : "datetime-local"}
							value={atInput}
							onChange={updateStartInput}
							required
						/>
						<TextInput
							label={allDay ? "End date" : "Ends"}
							type={allDay ? "date" : "datetime-local"}
							value={endInput}
							onChange={setEndInput}
							required
						/>
					</div>
					{!allDay ? (
						<TextInput
							label="Time zone"
							value={timeZone}
							onChange={setTimeZone}
							placeholder="Europe/Athens"
							required
						/>
					) : null}
					<Checkbox label="All day" checked={allDay} onChange={updateAllDay} />

					<div className="calendar-form-section">
						<Text size="sm" weight={700}>
							Schedule
						</Text>
						<div className="calendar-form-row">
							<Select
								label="Reminder"
								value={reminderInput}
								onChange={setReminderInput}
								data={reminderOptions}
							/>
							<Select
								label="Repeat"
								value={recurrence}
								onChange={(value) => setRecurrence(value as RecurrenceChoice)}
								data={[
									...RECURRENCE_OPTIONS,
									...(recurrence === "custom" ? [{ value: "custom", label: "Custom schedule" }] : []),
								]}
							/>
						</div>
						{recurrence !== "none" && recurrence !== "custom" ? (
							<>
								<div className="calendar-form-row">
									<TextInput
										label="Every"
										type="number"
										value={recurrenceInterval}
										onChange={setRecurrenceInterval}
									/>
									<Select
										label="Ends"
										value={recurrenceEnd}
										onChange={(value) => setRecurrenceEnd(value as RecurrenceEnd)}
										data={[
											{ value: "forever", label: "Never" },
											{ value: "count", label: "After occurrences" },
											{ value: "until", label: "On date" },
										]}
									/>
								</div>
								{recurrenceEnd === "count" ? (
									<TextInput
										label="Occurrences"
										type="number"
										value={recurrenceCount}
										onChange={setRecurrenceCount}
										required
									/>
								) : null}
								{recurrenceEnd === "until" ? (
									<TextInput
										label="Repeat through"
										type="datetime-local"
										value={recurrenceUntil}
										onChange={setRecurrenceUntil}
										required
									/>
								) : null}
							</>
						) : null}
						{advancedRecurrence && recurrence !== "none" ? (
							<Text size="xs" tone="dimmed">
								Advanced recurrence details will be preserved.
							</Text>
						) : null}
						{editingRecurring && originalRecurrence === null && recurrence === "custom" ? (
							<Text size="xs" tone="dimmed">
								Imported recurrence dates and exceptions will be preserved.
							</Text>
						) : null}
					</div>
					<div className="calendar-form-actions">
						<Button
							type="submit"
							leftIcon={editingId === null ? <Plus size={15} /> : <Pencil size={15} />}
							loading={saveMutation.isPending}
						>
							{editingId === null ? "Add" : "Save"}
						</Button>
						{editingId !== null ? (
							<Button
								tone="danger"
								variant="light"
								leftIcon={<Trash2 size={15} />}
								loading={removeMutation.isPending}
								onClick={() => requestDelete(editingId, title, editingRecurring)}
							>
								Delete
							</Button>
						) : null}
					</div>
				</form>
			</Sheet>
		</div>
	)
}

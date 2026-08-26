import { CalendarDays, Circle, CircleCheck, Pencil, Plus, RefreshCw, Trash2 } from "lucide-react"
import { FormEvent, useState } from "react"
import type { CalendarEntry, CalendarEventInput, EventDateParts } from "@clara/shared"
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query"
import { clara } from "../client"
import { ErrorPane, LoadingPane } from "../components/DataState"
import { DATE_LOCALE, timeFormat as TIME_FORMAT } from "../format"
import { Badge, Button, Checkbox, IconButton, Sheet, Text, Textarea, TextInput } from "../ui"
import "./calendar.css"

const CALENDAR_KEY = ["calendar"] as const
const DAY_MS = 24 * 60 * 60 * 1000
const LOCAL_TIME_ZONE = Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC"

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
	const calendarQuery = useQuery({ queryKey: CALENDAR_KEY, queryFn: () => clara.calendar.list() })

	const [editingId, setEditingId] = useState<number | null>(null)
	const [title, setTitle] = useState("")
	const [description, setDescription] = useState("")
	const [atInput, setAtInput] = useState("")
	const [endInput, setEndInput] = useState("")
	const [allDay, setAllDay] = useState(false)
	const [timeZone, setTimeZone] = useState(LOCAL_TIME_ZONE)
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
		setAtInput(atToInput(event.at, event.allDay))
		setEndInput(eventEndInput(event))
		setAllDay(event.allDay)
		setTimeZone(event.at.timeZone ?? LOCAL_TIME_ZONE)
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
			const input: CalendarEventInput = {
				title: title.trim(),
				description: description.trim(),
				allDay,
				at: { ...at, timeZone },
				duration,
			}
			return editingId === null ? clara.events.create(input) : clara.events.update(editingId, input)
		},
		onSuccess: async () => {
			setNotice(editingId === null ? "Event added" : "Event updated")
			setFormOpen(false)
			await invalidate()
		},
		onError: (error) => setNotice(error instanceof Error ? error.message : String(error)),
	})

	const removeMutation = useMutation({
		mutationFn: (id: number) => clara.events.remove(id),
		onSuccess: async () => {
			setNotice("Event deleted")
			setFormOpen(false)
			await invalidate()
		},
		onError: (error) => setNotice(error instanceof Error ? error.message : String(error)),
	})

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

	function renderBadges(event: CalendarEntry) {
		return (
			<div className="calendar-badges">
				{event.kind === "todo" ? <Badge tone={event.done ? "neutral" : "active"}>to do</Badge> : null}
				{event.blocked ? <Badge tone="warning">blocked</Badge> : null}
				{event.kind === "todo" && event.priority !== "normal" ? (
					<Badge tone={event.priority === "urgent" ? "danger" : "warning"}>{event.priority}</Badge>
				) : null}
				{event.recurrence ? <Badge tone="active">recurring</Badge> : null}
				{eventSpansMultipleDays(event) ? <Badge tone="warning">multi-day</Badge> : null}
				{event.allDay ? <Badge tone="neutral">all day</Badge> : null}
				{!event.allDay && event.at.timeZone ? <Badge tone="neutral">{event.at.timeZone}</Badge> : null}
			</div>
		)
	}

	function renderDayGroups(list: CalendarEntry[]) {
		return groupEventsByStartDay(list).map(([key, dayEvents]) => {
			const day = dateFromAt(dayEvents[0].at)
			return (
				<section className="calendar-agenda-day" key={key}>
					<div className="calendar-agenda-date">
						<Text size="xs" tone="dimmed">
							{day.toLocaleDateString(DATE_LOCALE, { weekday: "short" })}
						</Text>
						<Text weight={800}>{day.getDate()}</Text>
						<Text size="xs" tone="dimmed">
							{day.toLocaleDateString(DATE_LOCALE, { month: "short" })}
						</Text>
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
									{renderBadges(event)}
									<Text size="xs" tone="dimmed">
										{formatEventRange(event)}
									</Text>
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
										onClick={() => removeMutation.mutate(event.sourceId)}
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
				<div className="calendar-head-lead">
					<CalendarDays size={20} />
					<Text size="sm" tone="dimmed">
						{events.length} dated {events.length === 1 ? "item" : "items"}
					</Text>
				</div>
				<div className="calendar-head-actions">
					<IconButton aria-label="Refresh" onClick={() => void calendarQuery.refetch()}>
						<RefreshCw size={16} />
					</IconButton>
					<Button leftIcon={<Plus size={15} />} onClick={startNew}>
						New
					</Button>
				</div>
			</div>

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
							Tap New to add one.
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
				title={editingId === null ? "New event" : "Edit event"}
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
					<TextInput
						label={allDay ? "Start date" : "Starts"}
						type={allDay ? "date" : "datetime-local"}
						value={atInput}
						onChange={updateStartInput}
						required
					/>
					{!allDay ? (
						<TextInput
							label="Time zone"
							value={timeZone}
							onChange={setTimeZone}
							placeholder="Europe/Athens"
							required
						/>
					) : null}
					<TextInput
						label={allDay ? "End date" : "Ends"}
						type={allDay ? "date" : "datetime-local"}
						value={endInput}
						onChange={setEndInput}
						required
					/>
					<Checkbox label="All day" checked={allDay} onChange={updateAllDay} />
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
								onClick={() => removeMutation.mutate(editingId)}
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

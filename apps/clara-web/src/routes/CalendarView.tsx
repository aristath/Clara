import {
	ActionIcon,
	Badge,
	Button,
	Card,
	Checkbox,
	Group,
	ScrollArea,
	SegmentedControl,
	Stack,
	Text,
	Textarea,
	TextInput,
	Title,
	Tooltip,
} from "@mantine/core"
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query"
import { CalendarDays, ChevronLeft, ChevronRight, Pencil, Plus, RefreshCw, Trash2, X } from "lucide-react"
import { FormEvent, useState } from "react"
import type { CalendarEvent, CalendarEventInput, EventDateParts } from "@clara/shared"
import { clara } from "../client"
import { ErrorPane, LoadingPane } from "../components/DataState"

const EVENTS_KEY = ["events"] as const
const WEEKDAY_LABELS = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"] as const
const MONTH_LABEL_FORMAT = new Intl.DateTimeFormat(undefined, { month: "long", year: "numeric" })
const SHORT_DATE_FORMAT = new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric" })
const FULL_DATE_FORMAT = new Intl.DateTimeFormat(undefined, { weekday: "long", month: "long", day: "numeric" })

type CalendarMode = "month" | "week" | "list"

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

function inputToAt(value: string, allDay: boolean): EventDateParts | null {
	if (allDay) {
		const match = value.match(/^(\d{4})-(\d{2})-(\d{2})(?:T\d{2}:\d{2})?$/)
		if (!match) return null
		return { year: +match[1], month: +match[2], day: +match[3] }
	}

	const match = value.match(/^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})$/)
	if (!match) return null
	return { year: +match[1], month: +match[2], day: +match[3], hour: +match[4], minute: +match[5] }
}

function dateFromAt(at: EventDateParts): Date {
	return new Date(at.year, at.month - 1, at.day, at.hour ?? 0, at.minute ?? 0, at.second ?? 0)
}

function dateKey(date: Date): string {
	return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`
}

function eventDateKey(event: CalendarEvent): string {
	return `${event.at.year}-${pad(event.at.month)}-${pad(event.at.day)}`
}

function startOfDay(date: Date): Date {
	const copy = new Date(date)
	copy.setHours(0, 0, 0, 0)
	return copy
}

function addDays(date: Date, days: number): Date {
	const copy = new Date(date)
	copy.setDate(copy.getDate() + days)
	return copy
}

function addMonths(date: Date, months: number): Date {
	const copy = new Date(date)
	copy.setMonth(copy.getMonth() + months)
	return copy
}

function startOfWeek(date: Date): Date {
	const copy = startOfDay(date)
	const mondayOffset = (copy.getDay() + 6) % 7
	copy.setDate(copy.getDate() - mondayOffset)
	return copy
}

function isSameMonth(a: Date, b: Date): boolean {
	return a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth()
}

function buildMonthDays(cursorDate: Date): Date[] {
	const firstOfMonth = new Date(cursorDate.getFullYear(), cursorDate.getMonth(), 1)
	const start = startOfWeek(firstOfMonth)
	return Array.from({ length: 42 }, (_, index) => addDays(start, index))
}

function buildWeekDays(cursorDate: Date): Date[] {
	const start = startOfWeek(cursorDate)
	return Array.from({ length: 7 }, (_, index) => addDays(start, index))
}

function formatAt(at: EventDateParts, allDay: boolean): string {
	const date = dateFromAt(at)
	if (Number.isNaN(date.getTime())) return atToInput(at)
	return allDay
		? date.toLocaleDateString(undefined, { weekday: "short", year: "numeric", month: "short", day: "numeric" })
		: date.toLocaleString(undefined, { weekday: "short", year: "numeric", month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" })
}

function formatEventTime(event: CalendarEvent): string {
	if (event.allDay) return "All day"
	return dateFromAt(event.at).toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" })
}

function formatRangeLabel(mode: CalendarMode, cursorDate: Date): string {
	if (mode === "month") return MONTH_LABEL_FORMAT.format(cursorDate)
	if (mode === "list") return "Agenda"

	const start = startOfWeek(cursorDate)
	const end = addDays(start, 6)
	if (start.getFullYear() === end.getFullYear()) {
		if (start.getMonth() === end.getMonth()) {
			return `${SHORT_DATE_FORMAT.format(start)}-${end.getDate()}, ${end.getFullYear()}`
		}
		return `${SHORT_DATE_FORMAT.format(start)}-${SHORT_DATE_FORMAT.format(end)}, ${end.getFullYear()}`
	}
	return `${SHORT_DATE_FORMAT.format(start)}, ${start.getFullYear()}-${SHORT_DATE_FORMAT.format(end)}, ${end.getFullYear()}`
}

function compareAt(a: EventDateParts, b: EventDateParts): number {
	return (a.year - b.year)
		|| (a.month - b.month)
		|| (a.day - b.day)
		|| ((a.hour ?? 0) - (b.hour ?? 0))
		|| ((a.minute ?? 0) - (b.minute ?? 0))
}

function eventsForDay(eventsByDay: Map<string, CalendarEvent[]>, date: Date): CalendarEvent[] {
	return eventsByDay.get(dateKey(date)) ?? []
}

function groupEventsByDay(events: CalendarEvent[]): Map<string, CalendarEvent[]> {
	const grouped = new Map<string, CalendarEvent[]>()
	for (const event of events) {
		const key = eventDateKey(event)
		grouped.set(key, [...(grouped.get(key) ?? []), event])
	}
	return grouped
}

export function CalendarView() {
	const queryClient = useQueryClient()
	const eventsQuery = useQuery({ queryKey: EVENTS_KEY, queryFn: () => clara.events.list() })

	const [viewMode, setViewMode] = useState<CalendarMode>("month")
	const [cursorDate, setCursorDate] = useState(() => startOfDay(new Date()))
	const [editingId, setEditingId] = useState<number | null>(null)
	const [title, setTitle] = useState("")
	const [description, setDescription] = useState("")
	const [atInput, setAtInput] = useState("")
	const [allDay, setAllDay] = useState(false)
	const [notice, setNotice] = useState("")

	function resetForm() {
		setEditingId(null)
		setTitle("")
		setDescription("")
		setAtInput("")
		setAllDay(false)
	}

	function startNewForDate(date: Date = cursorDate) {
		setEditingId(null)
		setTitle("")
		setDescription("")
		setAllDay(false)
		setAtInput(`${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T09:00`)
		setNotice("")
	}

	const invalidate = () => queryClient.invalidateQueries({ queryKey: EVENTS_KEY })

	const saveMutation = useMutation({
		mutationFn: async () => {
			const at = inputToAt(atInput, allDay)
			if (!title.trim()) throw new Error("Title is required")
			if (!at) throw new Error(allDay ? "Pick a valid date" : "Pick a valid date and time")
			const input: CalendarEventInput = { title: title.trim(), description: description.trim(), allDay, at }
			return editingId === null ? clara.events.create(input) : clara.events.update(editingId, input)
		},
		onSuccess: async (event) => {
			setNotice(editingId === null ? "Event added" : "Event updated")
			setCursorDate(dateFromAt(event.at))
			resetForm()
			await invalidate()
		},
		onError: (error) => setNotice(error instanceof Error ? error.message : String(error)),
	})

	const removeMutation = useMutation({
		mutationFn: (id: number) => clara.events.remove(id),
		onSuccess: async () => {
			setNotice("Event deleted")
			await invalidate()
		},
		onError: (error) => setNotice(error instanceof Error ? error.message : String(error)),
	})

	function startEdit(event: CalendarEvent) {
		setEditingId(event.id)
		setTitle(event.title)
		setDescription(event.description)
		setAtInput(atToInput(event.at, event.allDay))
		setAllDay(event.allDay)
		setCursorDate(dateFromAt(event.at))
		setNotice("")
	}

	function updateAllDay(checked: boolean) {
		setAllDay(checked)
		setAtInput((current) => {
			if (!current) return current
			if (checked) return current.slice(0, 10)
			return current.includes("T") ? current : `${current}T09:00`
		})
	}

	function submit(event: FormEvent) {
		event.preventDefault()
		saveMutation.mutate()
	}

	function shiftCursor(delta: number) {
		setCursorDate((current) => viewMode === "month" ? addMonths(current, delta) : addDays(current, delta * 7))
	}

	function goToToday() {
		setCursorDate(startOfDay(new Date()))
	}

	if (eventsQuery.isLoading) return <LoadingPane label="Loading calendar" />
	if (eventsQuery.isError) return <ErrorPane error={eventsQuery.error} onRetry={() => void eventsQuery.refetch()} />

	const events = [...(eventsQuery.data?.events ?? [])].sort((a, b) => compareAt(a.at, b.at))
	const eventsByDay = groupEventsByDay(events)
	const todayKey = dateKey(new Date())
	const monthDays = buildMonthDays(cursorDate)
	const weekDays = buildWeekDays(cursorDate)

	function renderBadges(event: CalendarEvent) {
		return (
			<Group gap={4} wrap="nowrap">
				{event.recurrence ? <Badge size="xs" variant="light">recurring</Badge> : null}
				{event.allDay ? <Badge size="xs" variant="light" color="gray">all day</Badge> : null}
			</Group>
		)
	}

	function renderEventChip(event: CalendarEvent) {
		return (
			<button className="calendar-event-chip" key={event.id} type="button" onClick={() => startEdit(event)}>
				<span className="calendar-event-time">{formatEventTime(event)}</span>
				<span className="calendar-event-title">{event.title}</span>
			</button>
		)
	}

	function renderMonthView() {
		return (
			<div className="calendar-month-grid">
				{WEEKDAY_LABELS.map((day) => (
					<div className="calendar-weekday-label" key={day}>{day}</div>
				))}
				{monthDays.map((date) => {
					const key = dateKey(date)
					const dayEvents = eventsForDay(eventsByDay, date)
					const classes = [
						"calendar-month-day",
						isSameMonth(date, cursorDate) ? "" : "muted",
						key === todayKey ? "today" : "",
					].filter(Boolean).join(" ")

					return (
						<section className={classes} key={key}>
							<Group justify="space-between" align="center" gap="xs" wrap="nowrap" className="calendar-day-head">
								<button
									aria-label={`Add event on ${FULL_DATE_FORMAT.format(date)}`}
									className="calendar-day-number"
									type="button"
									onClick={() => startNewForDate(date)}
								>
									{date.getDate()}
								</button>
								{dayEvents.length > 0 ? <Text size="xs" c="dimmed">{dayEvents.length}</Text> : null}
							</Group>
							<div className="calendar-day-events">
								{dayEvents.map(renderEventChip)}
							</div>
						</section>
					)
				})}
			</div>
		)
	}

	function renderWeekView() {
		return (
			<div className="calendar-week-grid">
				{weekDays.map((date) => {
					const key = dateKey(date)
					const dayEvents = eventsForDay(eventsByDay, date)
					return (
						<section className={key === todayKey ? "calendar-week-day today" : "calendar-week-day"} key={key}>
							<div className="calendar-week-day-head">
								<Text size="xs" c="dimmed">{WEEKDAY_LABELS[(date.getDay() + 6) % 7]}</Text>
								<button
									aria-label={`Add event on ${FULL_DATE_FORMAT.format(date)}`}
									className="calendar-week-date"
									type="button"
									onClick={() => startNewForDate(date)}
								>
									{date.getDate()}
								</button>
							</div>
							<div className="calendar-week-events">
								{dayEvents.length === 0 ? (
									<Text size="xs" c="dimmed">Open</Text>
								) : dayEvents.map((event) => (
									<button className="calendar-week-event" key={event.id} type="button" onClick={() => startEdit(event)}>
										<span className="calendar-event-time">{formatEventTime(event)}</span>
										<strong>{event.title}</strong>
										{event.description ? <span className="calendar-event-note">{event.description}</span> : null}
										{event.recurrence || event.allDay ? renderBadges(event) : null}
									</button>
								))}
							</div>
						</section>
					)
				})}
			</div>
		)
	}

	function renderAgendaView() {
		if (events.length === 0) {
			return (
				<div className="empty-state">
					<Text c="dimmed" size="sm">No events.</Text>
				</div>
			)
		}

		const grouped = Array.from(eventsByDay.entries())

		return (
			<ScrollArea className="calendar-agenda-scroll">
				<Stack gap="sm">
					{grouped.map(([key, dayEvents]) => {
						const day = dateFromAt(dayEvents[0].at)
						return (
							<section className="calendar-agenda-day" key={key}>
								<div className="calendar-agenda-date">
									<Text size="xs" c="dimmed">{day.toLocaleDateString(undefined, { weekday: "short" })}</Text>
									<Text fw={800}>{day.getDate()}</Text>
									<Text size="xs" c="dimmed">{day.toLocaleDateString(undefined, { month: "short" })}</Text>
								</div>
								<div className="calendar-agenda-events">
									{dayEvents.map((event) => (
										<div className="calendar-agenda-event" key={event.id}>
											<div className="min-w-0">
												<Group gap="xs" wrap="nowrap">
													<Text fw={700} className="truncate">{event.title}</Text>
													{renderBadges(event)}
												</Group>
												<Text size="xs" c="dimmed">{formatAt(event.at, event.allDay)}</Text>
												{event.description ? <Text size="sm" className="calendar-agenda-note">{event.description}</Text> : null}
											</div>
											<Group gap={4} wrap="nowrap" className="calendar-agenda-actions">
												<Tooltip label="Edit">
													<ActionIcon variant="subtle" aria-label={`Edit ${event.title}`} onClick={() => startEdit(event)}>
														<Pencil size={15} />
													</ActionIcon>
												</Tooltip>
												<Tooltip label="Delete">
													<ActionIcon
														variant="subtle"
														color="red"
														aria-label={`Delete ${event.title}`}
														loading={removeMutation.isPending}
														onClick={() => removeMutation.mutate(event.id)}
													>
														<Trash2 size={15} />
													</ActionIcon>
												</Tooltip>
											</Group>
										</div>
									))}
								</div>
							</section>
						)
					})}
				</Stack>
			</ScrollArea>
		)
	}

	return (
		<Stack gap="md" className="calendar-workbench">
			<Group justify="space-between" className="calendar-page-head" align="flex-start">
				<Group gap="xs" wrap="nowrap">
					<CalendarDays size={22} />
					<div>
						<Title order={2}>Calendar</Title>
						<Text size="xs" c="dimmed">{events.length} {events.length === 1 ? "event" : "events"}</Text>
					</div>
				</Group>
				<Group gap="xs" wrap="nowrap">
					<Tooltip label="Refresh">
						<ActionIcon variant="subtle" aria-label="Refresh" onClick={() => void eventsQuery.refetch()}>
							<RefreshCw size={16} />
						</ActionIcon>
					</Tooltip>
				</Group>
			</Group>

			{notice ? <div className={notice.toLowerCase().includes("required") || notice.toLowerCase().includes("valid") ? "status-banner error" : "status-banner"}>{notice}</div> : null}

			<div className="calendar-layout">
				<Card className="panel calendar-main-panel">
					<div className="calendar-toolbar">
						<Group gap="xs" wrap="nowrap">
							<Tooltip label="Previous">
								<ActionIcon variant="subtle" aria-label="Previous" onClick={() => shiftCursor(-1)} disabled={viewMode === "list"}>
									<ChevronLeft size={16} />
								</ActionIcon>
							</Tooltip>
							<Tooltip label="Next">
								<ActionIcon variant="subtle" aria-label="Next" onClick={() => shiftCursor(1)} disabled={viewMode === "list"}>
									<ChevronRight size={16} />
								</ActionIcon>
							</Tooltip>
							<Button variant="subtle" leftSection={<CalendarDays size={15} />} onClick={goToToday}>Today</Button>
						</Group>
						<Title order={3} className="calendar-range-title">{formatRangeLabel(viewMode, cursorDate)}</Title>
						<SegmentedControl
							size="xs"
							value={viewMode}
							onChange={(value) => setViewMode(value as CalendarMode)}
							data={[
								{ label: "Month", value: "month" },
								{ label: "Week", value: "week" },
								{ label: "List", value: "list" },
							]}
						/>
					</div>

					<div className="calendar-view-shell">
						{viewMode === "month" ? renderMonthView() : null}
						{viewMode === "week" ? renderWeekView() : null}
						{viewMode === "list" ? renderAgendaView() : null}
					</div>
				</Card>

				<Card className="panel calendar-editor-panel">
					<form onSubmit={submit} className="calendar-event-form">
						<Group justify="space-between" wrap="nowrap" align="flex-start">
							<div className="min-w-0">
								<Text fw={800}>{editingId === null ? "New event" : "Edit event"}</Text>
								{editingId !== null ? <Text size="xs" c="dimmed">#{editingId}</Text> : null}
							</div>
							<Group gap={4} wrap="nowrap">
								<Tooltip label="New event">
									<ActionIcon type="button" variant="subtle" aria-label="New event" onClick={() => startNewForDate()}>
										<Plus size={15} />
									</ActionIcon>
								</Tooltip>
								{editingId !== null ? (
									<Tooltip label="Cancel">
										<ActionIcon type="button" variant="subtle" aria-label="Cancel edit" onClick={resetForm}>
											<X size={15} />
										</ActionIcon>
									</Tooltip>
								) : null}
							</Group>
						</Group>
						<TextInput label="Title" value={title} onChange={(event) => setTitle(event.currentTarget.value)} placeholder="Event title" required />
						<Textarea label="Description" value={description} onChange={(event) => setDescription(event.currentTarget.value)} autosize minRows={3} />
						<div className="calendar-when-row">
							<TextInput
								label={allDay ? "Date" : "When"}
								type={allDay ? "date" : "datetime-local"}
								value={atInput}
								onChange={(event) => setAtInput(event.currentTarget.value)}
								required
							/>
							<Checkbox label="All day" checked={allDay} onChange={(event) => updateAllDay(event.currentTarget.checked)} />
						</div>
						<Group justify="space-between">
							<Button type="submit" leftSection={editingId === null ? <Plus size={15} /> : <Pencil size={15} />} loading={saveMutation.isPending}>
								{editingId === null ? "Add" : "Save"}
							</Button>
							{editingId !== null ? (
								<Button
									type="button"
									variant="subtle"
									color="red"
									leftSection={<Trash2 size={15} />}
									loading={removeMutation.isPending}
									onClick={() => removeMutation.mutate(editingId)}
								>
									Delete
								</Button>
							) : null}
						</Group>
					</form>
				</Card>
			</div>
		</Stack>
	)
}

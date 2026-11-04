import { EventScheduleEditor, dateInputValue, instantDateParts } from "../components/EventScheduleEditor"
import { RecurrenceEditor } from "../components/RecurrenceEditor"
import { Circle, CircleCheck, Pencil, Plus, RefreshCw, Trash2, MoreHorizontal } from "lucide-react"
import { FormEvent, useState } from "react"
import type {
	CalendarEntry,
	CalendarEvent,
	CalendarAnchor,
	CalendarEventInput,
	NativeEventSchedule,
} from "@clara/shared"
import { useMutation, useInfiniteQuery, useQueryClient, useQuery } from "@tanstack/react-query"
import { clara } from "../client"
import { ErrorPane, LoadingPane } from "../components/DataState"
import { DATE_LOCALE } from "../format"
import { Button, Checkbox, IconButton, Select, Sheet, Text, Textarea, TextInput, Menu } from "../ui"
import { REMINDER_OPTIONS } from "./schedule"
import "./calendar.css"

const CALENDAR_KEY = ["calendar"] as const
import {
	calendarWindow,
	eventMetadataPayload,
	pad,
	atToInput,
	inputToAt,
	defaultEndInputForStart,
	metadataString,
	metadataNumber,
	reminderLabel,
	formatAgendaTime,
	groupEventsByStartDay,
	dateFromAt,
	DAY_MS,
} from "../features/calendar/calendar-utils"
export { eventMetadataPayload } from "../features/calendar/calendar-utils"
export function CalendarView() {
	const queryClient = useQueryClient()
	const syncStatus = useQuery({
		queryKey: ["calendar-sync"],
		queryFn: () => clara.calendar.syncStatus(),
		refetchInterval: 30_000,
	})
	const syncMutation = useMutation({
		mutationFn: () => clara.calendar.sync(),
		onSuccess: async (result) => {
			queryClient.setQueryData(["calendar-sync"], result)
			await queryClient.invalidateQueries({ queryKey: CALENDAR_KEY })
			await queryClient.invalidateQueries({ queryKey: ["events"] })
		},
	})
	const [range, setRange] = useState(calendarWindow)
	const [rangeFrom, setRangeFrom] = useState(range.from)
	const [rangeTo, setRangeTo] = useState(range.to)
	const calendarQuery = useInfiniteQuery({
		queryKey: [...CALENDAR_KEY, range.from, range.to],
		initialPageParam: undefined as string | undefined,
		queryFn: ({ pageParam, signal }) => clara.calendar.list({ ...range, cursor: pageParam, signal }),
		getNextPageParam: (page) => page.nextCursor ?? undefined,
		refetchInterval: (query) => (query.state.data?.pages.some((page) => page.warnings?.length) ? 3000 : false),
	})

	const timeZone = calendarQuery.data?.pages[0]?.timeZone
	const [manageOpen, setManageOpen] = useState(false)
	const storedEvents = useQuery({ queryKey: ["events"], queryFn: () => clara.events.list(), enabled: manageOpen })
	const [editingId, setEditingId] = useState<number | null>(null)
	const [title, setTitle] = useState("")
	const [description, setDescription] = useState("")
	const [atInput, setAtInput] = useState("")
	const [endInput, setEndInput] = useState("")
	const [allDay, setAllDay] = useState(false)
	const [scheduleTimeZone, setScheduleTimeZone] = useState<string | undefined>()
	const [location, setLocation] = useState("")
	const [metadata, setMetadata] = useState<Record<string, unknown>>({})
	const [reminderInput, setReminderInput] = useState("off")
	const [recurrence, setRecurrence] = useState<Record<string, unknown> | null>(null)
	const [editingRecurring, setEditingRecurring] = useState(false)
	const [nativeSchedule, setNativeSchedule] = useState<NativeEventSchedule>({})
	const [occurrenceEdit, setOccurrenceEdit] = useState<{ source: CalendarEvent; originalStart: number } | null>(null)
	const [yearUnknown, setYearUnknown] = useState(false)
	const [birthdayMonth, setBirthdayMonth] = useState("1")
	const [birthdayDay, setBirthdayDay] = useState("1")
	const [durationOverride, setDurationOverride] = useState("")
	const [notice, setNotice] = useState("")
	const [formOpen, setFormOpen] = useState(false)
	const [showPast, setShowPast] = useState(false)

	const invalidate = () => queryClient.invalidateQueries({ queryKey: CALENDAR_KEY })

	function startNew() {
		setEditingId(null)
		setNativeSchedule({})
		setOccurrenceEdit(null)
		setYearUnknown(false)
		setDurationOverride("")
		setTitle("")
		setDescription("")
		setAllDay(false)
		setLocation("")
		setMetadata({})
		setScheduleTimeZone(timeZone)
		setReminderInput("off")
		setRecurrence(null)
		setEditingRecurring(false)
		const now = instantDateParts(Date.now(), timeZone!)
		const start = `${now.year}-${pad(now.month)}-${pad(now.day)}T09:00`
		setAtInput(start)
		setEndInput(defaultEndInputForStart(start, false))
		setNotice("")
		setFormOpen(true)
	}

	async function startEdit(sourceId: number, occurrence?: CalendarEntry) {
		try {
			const source = await clara.events.get(sourceId)
			const item = occurrence ?? source
			const anchor = item.at
			setScheduleTimeZone(anchor.timeZone ?? timeZone)
			setEditingId(sourceId)
			setTitle(item.title)
			setDescription(item.description)
			setAllDay(item.allDay)
			setAtInput(anchor.year === undefined ? "" : atToInput(anchor, item.allDay))
			setYearUnknown(anchor.year === undefined)
			setBirthdayMonth(String(anchor.month))
			setBirthdayDay(String(anchor.day))
			setMetadata(item.metadata)
			setLocation(metadataString(item.metadata, "location"))
			const reminder = metadataNumber(item.metadata, "reminderMinutesBefore")
			setReminderInput(reminder === null ? "off" : String(reminder))
			setRecurrence(occurrence ? null : source.recurrence)
			setNativeSchedule({
				inclusionRules: source.inclusionRules,
				additionalDates: source.additionalDates,
				excludedDates: source.excludedDates,
				exclusionRules: source.exclusionRules,
				exceptions: source.exceptions,
			})
			setOccurrenceEdit(occurrence ? { source, originalStart: occurrence.originalStartEpochMs } : null)
			setDurationOverride(item.duration)
			if (anchor.year !== undefined) {
				const preview = await clara.calendar.preview({
					at: anchor,
					duration: item.duration,
					allDay: item.allDay,
				})
				const endAt =
					!item.allDay && anchor.timeZone && anchor.timeZone !== timeZone
						? instantDateParts(preview.endEpochMs, anchor.timeZone)
						: item.allDay
							? preview.displayEndAt
							: preview.endAt
				setEndInput(atToInput(endAt, item.allDay))
			} else setEndInput(atToInput(anchor, item.allDay))
			setEditingRecurring(
				source.recurrence !== null ||
					!!source.inclusionRules?.length ||
					!!source.additionalDates?.length ||
					!!source.exceptions?.length,
			)
			setManageOpen(false)
			setNotice("")
			setFormOpen(true)
		} catch (cause) {
			setNotice(cause instanceof Error ? cause.message : String(cause))
		}
	}

	const saveMutation = useMutation({
		mutationFn: async () => {
			const at: CalendarAnchor | null = yearUnknown
				? { month: Number(birthdayMonth), day: Number(birthdayDay) }
				: inputToAt(atInput, allDay)
			let duration = durationOverride || "PT0S"
			if (!title.trim()) throw new Error("Title is required")
			if (!at) throw new Error(allDay ? "Pick a valid start date" : "Pick a valid start date and time")
			at.timeZone = scheduleTimeZone ?? timeZone
			if (!yearUnknown) {
				const preview = await clara.calendar.preview({
					at: at,
					allDay,
					...(durationOverride
						? { duration: durationOverride }
						: { endAt: { ...inputToAt(endInput, allDay)!, timeZone: scheduleTimeZone ?? timeZone } }),
				})
				duration = preview.duration
			}

			const nextMetadata = eventMetadataPayload(metadata, location, reminderInput)
			const input: CalendarEventInput = {
				title: title.trim(),
				description: description.trim(),
				allDay,
				at: at,
				duration,
				metadata: nextMetadata,
				recurrence,
				...nativeSchedule,
			}
			if (occurrenceEdit) {
				const {
					inclusionRules: _rules,
					recurrence: _,
					additionalDates: __,
					excludedDates: ___,
					exclusionRules: ____,
					exceptions: _____,
					...replacement
				} = input
				return clara.events.update(occurrenceEdit.source.id, {
					exceptions: [
						...(occurrenceEdit.source.exceptions ?? []).filter(
							(e) => e.originalStart !== occurrenceEdit.originalStart,
						),
						{ originalStart: occurrenceEdit.originalStart, replacement },
					],
				})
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
	const occurrenceMutation = useMutation({
		mutationFn: async ({ entry, restore = false }: { entry: CalendarEntry; restore?: boolean }) => {
			const source = await clara.events.get(entry.sourceId)
			const exceptions = (source.exceptions ?? []).filter((e) => e.originalStart !== entry.originalStartEpochMs)
			if (!restore) exceptions.push({ originalStart: entry.originalStartEpochMs })
			return clara.events.update(source.id, { exceptions })
		},
		onSuccess: invalidate,
		onError: (cause) => setNotice(cause instanceof Error ? cause.message : String(cause)),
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
		setDurationOverride("")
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

	const events = [
		...new Map(
			calendarQuery.data?.pages.flatMap((page) => page.entries).map((entry) => [entry.id, entry]) ?? [],
		).values(),
	].sort(
		(a, b) =>
			a.startEpochMs - b.startEpochMs ||
			a.kind.localeCompare(b.kind) ||
			a.sourceId - b.sourceId ||
			a.originalStartEpochMs - b.originalStartEpochMs,
	)
	const today = instantDateParts(new Date().getTime(), timeZone!)
	const dayStart = dateInputValue({ ...today, hour: 0, minute: 0 })
	const upcoming = events.filter((event) => dateInputValue(event.endAt) > dayStart)
	const past = events.filter((event) => dateInputValue(event.endAt) <= dayStart)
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
						<span>{day.toLocaleDateString(DATE_LOCALE, { timeZone: "UTC", weekday: "short" })}</span>
						<strong>{day.getUTCDate()}</strong>
						<span>{day.toLocaleDateString(DATE_LOCALE, { timeZone: "UTC", month: "short" })}</span>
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
										event.kind === "event"
											? startEdit(event.sourceId)
											: toggleTodoMutation.mutate(event)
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
									<Menu
										trigger={
											<IconButton aria-label={"Actions for " + event.title}>
												<MoreHorizontal size={16} />
											</IconButton>
										}
										items={[
											{
												key: "edit",
												label: event.recurring ? "Edit series" : "Edit event",
												onClick: () => {
													void startEdit(event.sourceId)
												},
											},
											...(event.recurring
												? [
														{
															key: "edit-occurrence",
															label: "Edit this occurrence",
															onClick: () => {
																void startEdit(event.sourceId, event)
															},
														},
														{
															key: "cancel-occurrence",
															label: "Cancel this occurrence",
															onClick: () => occurrenceMutation.mutate({ entry: event }),
														},
														...(event.isException
															? [
																	{
																		key: "restore-occurrence",
																		label: "Restore original occurrence",
																		onClick: () =>
																			occurrenceMutation.mutate({
																				entry: event,
																				restore: true,
																			}),
																	},
																]
															: []),
													]
												: []),
											{
												key: "delete",
												label: event.recurring ? "Delete entire series" : "Delete event",
												tone: "danger",
												onClick: () =>
													requestDelete(event.sourceId, event.title, event.recurring),
											},
										]}
									/>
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
					{syncStatus.data?.calendars.length ? (
						<Button
							variant="subtle"
							loading={syncMutation.isPending || syncStatus.data.running}
							onClick={() => syncMutation.mutate()}
						>
							Sync calendars
						</Button>
					) : null}
					<IconButton aria-label="Refresh" onClick={() => void calendarQuery.refetch()}>
						<RefreshCw size={16} />
					</IconButton>
					<Button variant="subtle" onClick={() => setManageOpen(true)}>
						Manage events
					</Button>
					<Button leftIcon={<Plus size={15} />} onClick={startNew}>
						New
					</Button>
				</div>
			</div>
			{syncStatus.data?.calendars.length ? (
				<Text size="sm" tone="dimmed">
					{syncStatus.data.calendars.map((calendar) => calendar.name).join(", ")}
					{syncStatus.data.lastSuccessAt
						? ` · Synced ${new Date(syncStatus.data.lastSuccessAt).toLocaleString(DATE_LOCALE)}`
						: " · Awaiting sync"}
				</Text>
			) : null}
			{syncStatus.data?.errors.map((message) => (
				<Text key={message} size="sm">
					{message}
				</Text>
			))}
			{syncMutation.error ? <Text size="sm">{syncMutation.error.message}</Text> : null}

			<form
				className="calendar-form-row"
				onSubmit={(event) => {
					event.preventDefault()
					const from = Date.parse(rangeFrom + "T00:00:00Z")
					const to = Date.parse(rangeTo + "T00:00:00Z") + DAY_MS - 1
					if (!Number.isFinite(from) || !Number.isFinite(to) || to < from) {
						setNotice("Choose a valid date range.")
						return
					}
					setRange({ from: rangeFrom, to: rangeTo })
					setNotice("")
				}}
			>
				<TextInput label="Show from" type="date" value={rangeFrom} onChange={setRangeFrom} required />
				<TextInput label="Show through" type="date" value={rangeTo} onChange={setRangeTo} required />
				<Button type="submit" variant="light">
					Show dates
				</Button>
			</form>

			{calendarQuery.data?.pages.some((page) => page.warnings?.length) ? (
				<div className="status-banner error" role="status">
					Some calendar data is temporarily unavailable. Your events are preserved; refresh to retry.
				</div>
			) : null}

			{calendarQuery.hasNextPage ? (
				<Button
					variant="light"
					loading={calendarQuery.isFetchingNextPage}
					onClick={() => {
						void calendarQuery.fetchNextPage()
					}}
				>
					Load more occurrences
				</Button>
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
				opened={manageOpen}
				onClose={() => setManageOpen(false)}
				title="Manage events"
				position="bottom"
				size="auto"
				withCloseButton
			>
				<Text size="sm" tone="dimmed">
					All stored events, including series with no visible occurrences.
				</Text>
				{storedEvents.isLoading ? (
					<LoadingPane label="Loading events" />
				) : storedEvents.isError ? (
					<ErrorPane error={storedEvents.error} onRetry={() => void storedEvents.refetch()} />
				) : (
					<div className="calendar-form">
						{storedEvents.data?.events.map((event) => (
							<Button key={event.id} variant="light" onClick={() => void startEdit(event.id)}>
								{event.title}
							</Button>
						))}
					</div>
				)}
			</Sheet>

			<Sheet
				opened={formOpen}
				onClose={() => setFormOpen(false)}
				position="bottom"
				size="auto"
				title={
					editingId === null
						? "New event"
						: occurrenceEdit
							? "Edit occurrence"
							: editingRecurring
								? "Edit series"
								: "Edit event"
				}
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
					{syncStatus.data?.calendars.length ? (
						<Select
							label="Calendar"
							value={
								typeof metadata.calendarSync === "object" &&
								metadata.calendarSync !== null &&
								"calendar" in metadata.calendarSync
									? String(metadata.calendarSync.calendar)
									: ""
							}
							onChange={(calendar) =>
								setMetadata((current) => ({ ...current, calendarSync: { calendar } }))
							}
							disabled={editingId !== null}
							data={[
								{ value: "", label: "Default calendar" },
								...syncStatus.data.calendars.map((calendar) => ({
									value: calendar.uid,
									label: calendar.name,
								})),
							]}
						/>
					) : null}
					{scheduleTimeZone && scheduleTimeZone !== timeZone ? (
						<Text size="sm" tone="dimmed">
							This imported series repeats in {scheduleTimeZone}; its schedule below uses that timezone.
						</Text>
					) : null}
					{yearUnknown ? (
						<div className="calendar-form-row">
							<TextInput
								label="Birthday month"
								type="number"
								value={birthdayMonth}
								onChange={setBirthdayMonth}
								required
							/>
							<TextInput
								label="Birthday day"
								type="number"
								value={birthdayDay}
								onChange={setBirthdayDay}
								required
							/>
						</div>
					) : (
						<div className="calendar-form-row">
							<TextInput
								label={allDay ? "Start date" : "Starts"}
								type={allDay ? "date" : "datetime-local"}
								step="any"
								value={atInput}
								onChange={updateStartInput}
								required
							/>
							<TextInput
								label={allDay ? "End date" : "Ends"}
								type={allDay ? "date" : "datetime-local"}
								step="any"
								value={endInput}
								onChange={(value) => {
									setEndInput(value)
									setDurationOverride("")
								}}
								required
							/>
						</div>
					)}

					<Checkbox label="All day" checked={allDay} onChange={updateAllDay} />
					{!occurrenceEdit && (
						<Checkbox
							label="Birthday without a known year"
							checked={yearUnknown}
							onChange={(unknown) => {
								setYearUnknown(unknown)
								if (unknown) {
									setAllDay(true)
									setRecurrence({ "@type": "RecurrenceRule", frequency: "yearly" })
								}
							}}
						/>
					)}
					<TextInput
						label="Duration (ISO 8601, optional)"
						value={durationOverride}
						onChange={setDurationOverride}
						placeholder="PT1H, P1D or P1M; otherwise use the end field"
					/>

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
						</div>
						{!occurrenceEdit && (
							<>
								<RecurrenceEditor
									key={editingId ?? "new"}
									value={recurrence}
									onChange={setRecurrence}
								/>
								<EventScheduleEditor
									timeZone={scheduleTimeZone ?? timeZone!}
									value={nativeSchedule}
									onChange={setNativeSchedule}
									anchor={{
										...(inputToAt(atInput, allDay) ?? {
											year: today.year,
											month: Number(birthdayMonth),
											day: Number(birthdayDay),
										}),
									}}
								/>
							</>
						)}
					</div>
					<div className="calendar-form-actions">
						<Button
							type="submit"
							leftIcon={editingId === null ? <Plus size={15} /> : <Pencil size={15} />}
							loading={saveMutation.isPending}
						>
							{editingId === null ? "Add" : occurrenceEdit ? "Save occurrence" : "Save series"}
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

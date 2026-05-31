import {
	ActionIcon,
	Badge,
	Button,
	Card,
	Checkbox,
	Group,
	Stack,
	Text,
	Textarea,
	TextInput,
	Title,
	Tooltip,
} from "@mantine/core"
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query"
import { CalendarDays, Pencil, Plus, RefreshCw, Trash2, X } from "lucide-react"
import { FormEvent, useState } from "react"
import type { CalendarEvent, CalendarEventInput, EventDateParts } from "@clara/shared"
import { clara } from "../client"
import { ErrorPane, LoadingPane } from "../components/DataState"

const EVENTS_KEY = ["events"] as const

function pad(value: number): string {
	return String(value).padStart(2, "0")
}

function atToInput(at: EventDateParts): string {
	return `${at.year}-${pad(at.month)}-${pad(at.day)}T${pad(at.hour ?? 0)}:${pad(at.minute ?? 0)}`
}

function inputToAt(value: string): EventDateParts | null {
	const match = value.match(/^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})$/)
	if (!match) return null
	return { year: +match[1], month: +match[2], day: +match[3], hour: +match[4], minute: +match[5] }
}

function formatAt(at: EventDateParts, allDay: boolean): string {
	const date = new Date(at.year, at.month - 1, at.day, at.hour ?? 0, at.minute ?? 0)
	if (Number.isNaN(date.getTime())) return atToInput(at)
	return allDay
		? date.toLocaleDateString(undefined, { weekday: "short", year: "numeric", month: "short", day: "numeric" })
		: date.toLocaleString(undefined, { weekday: "short", year: "numeric", month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" })
}

function compareAt(a: EventDateParts, b: EventDateParts): number {
	return (a.year - b.year)
		|| (a.month - b.month)
		|| (a.day - b.day)
		|| ((a.hour ?? 0) - (b.hour ?? 0))
		|| ((a.minute ?? 0) - (b.minute ?? 0))
}

export function CalendarView() {
	const queryClient = useQueryClient()
	const eventsQuery = useQuery({ queryKey: EVENTS_KEY, queryFn: () => clara.events.list() })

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

	const invalidate = () => queryClient.invalidateQueries({ queryKey: EVENTS_KEY })

	const saveMutation = useMutation({
		mutationFn: async () => {
			const at = inputToAt(atInput)
			if (!title.trim()) throw new Error("Title is required")
			if (!at) throw new Error("Pick a valid date and time")
			const input: CalendarEventInput = { title: title.trim(), description: description.trim(), allDay, at }
			return editingId === null ? clara.events.create(input) : clara.events.update(editingId, input)
		},
		onSuccess: async () => {
			setNotice(editingId === null ? "Event added" : "Event updated")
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
		setAtInput(atToInput(event.at))
		setAllDay(event.allDay)
	}

	function submit(event: FormEvent) {
		event.preventDefault()
		saveMutation.mutate()
	}

	if (eventsQuery.isLoading) return <LoadingPane label="Loading calendar" />
	if (eventsQuery.isError) return <ErrorPane error={eventsQuery.error} onRetry={() => void eventsQuery.refetch()} />

	const events = [...(eventsQuery.data?.events ?? [])].sort((a, b) => compareAt(a.at, b.at))

	return (
		<Stack gap="md" p="md">
			<Group justify="space-between">
				<Group gap="xs"><CalendarDays size={20} /><Title order={3}>Calendar</Title></Group>
				<Tooltip label="Refresh">
					<ActionIcon variant="subtle" aria-label="Refresh" onClick={() => void eventsQuery.refetch()}>
						<RefreshCw size={16} />
					</ActionIcon>
				</Tooltip>
			</Group>

			<Card className="panel">
				<form onSubmit={submit}>
					<Stack gap="sm">
						<Text fw={500}>{editingId === null ? "Add event" : `Edit event #${editingId}`}</Text>
						<TextInput label="Title" value={title} onChange={(event) => setTitle(event.currentTarget.value)} placeholder="Event title" required />
						<Textarea label="Description" value={description} onChange={(event) => setDescription(event.currentTarget.value)} autosize minRows={2} />
						<Group align="end">
							<TextInput label="When" type="datetime-local" value={atInput} onChange={(event) => setAtInput(event.currentTarget.value)} required />
							<Checkbox label="All day" checked={allDay} onChange={(event) => setAllDay(event.currentTarget.checked)} mb={8} />
						</Group>
						<Group>
							<Button type="submit" leftSection={editingId === null ? <Plus size={15} /> : <Pencil size={15} />} loading={saveMutation.isPending}>
								{editingId === null ? "Add" : "Save"}
							</Button>
							{editingId !== null && (
								<Button variant="subtle" leftSection={<X size={15} />} onClick={resetForm}>Cancel</Button>
							)}
						</Group>
					</Stack>
				</form>
			</Card>

			{notice ? <Text size="sm" c="dimmed">{notice}</Text> : null}

			<Stack gap="xs">
				{events.length === 0 ? (
					<Text c="dimmed" size="sm">No events.</Text>
				) : events.map((event) => (
					<Card key={event.id} className="panel" padding="sm">
						<Group justify="space-between" wrap="nowrap" align="flex-start">
							<Stack gap={2}>
								<Group gap="xs">
									<Text fw={500}>{event.title}</Text>
									{event.recurrence ? <Badge size="xs" variant="light">recurring</Badge> : null}
									{event.allDay ? <Badge size="xs" variant="light" color="gray">all day</Badge> : null}
								</Group>
								<Text size="xs" c="dimmed">{formatAt(event.at, event.allDay)}</Text>
								{event.description ? <Text size="sm">{event.description}</Text> : null}
							</Stack>
							<Group gap={4} wrap="nowrap">
								<Tooltip label="Edit">
									<ActionIcon variant="subtle" aria-label={`Edit ${event.title}`} onClick={() => startEdit(event)}>
										<Pencil size={15} />
									</ActionIcon>
								</Tooltip>
								<Tooltip label="Delete">
									<ActionIcon variant="subtle" color="red" aria-label={`Delete ${event.title}`} loading={removeMutation.isPending} onClick={() => removeMutation.mutate(event.id)}>
										<Trash2 size={15} />
									</ActionIcon>
								</Tooltip>
							</Group>
						</Group>
					</Card>
				))}
			</Stack>
		</Stack>
	)
}

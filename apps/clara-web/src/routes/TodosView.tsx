import {
	closestCenter,
	DndContext,
	KeyboardSensor,
	PointerSensor,
	useSensor,
	useSensors,
	type DragEndEvent,
} from "@dnd-kit/core"
import {
	arrayMove,
	SortableContext,
	sortableKeyboardCoordinates,
	useSortable,
	verticalListSortingStrategy,
} from "@dnd-kit/sortable"
import { CSS } from "@dnd-kit/utilities"
import type { EventDateParts, TodoItem, TodoItemInput } from "@clara/shared"
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query"
import { Archive, ArchiveRestore, Pencil, Plus, Search, Trash2 } from "lucide-react"
import { FormEvent, type CSSProperties, useState } from "react"
import { clara } from "../client"
import { ErrorPane, LoadingPane } from "../components/DataState"
import { Button, Checkbox, IconButton, SegmentedControl, Select, Sheet, Text, Textarea, TextInput } from "../ui"
import "./todos.css"

const TODOS_KEY = ["todos"] as const
const SORT_ORDER_STEP = 1024

type TodoSection = "open" | "completed" | "archived"
type RecurrenceChoice = "none" | "daily" | "weekly" | "monthly" | "yearly" | "hourly" | "custom"

const RECURRENCE_OPTIONS = [
	{ value: "none", label: "Does not repeat" },
	{ value: "daily", label: "Daily" },
	{ value: "weekly", label: "Weekly" },
	{ value: "monthly", label: "Monthly" },
	{ value: "yearly", label: "Yearly" },
	{ value: "hourly", label: "Hourly" },
] as const

const SIMPLE_RECURRENCE_FIELDS = new Set(["@type", "frequency", "interval", "count"])
const REMINDER_OPTIONS = [
	{ value: "off", label: "Off" },
	{ value: "0", label: "At time" },
	{ value: "10", label: "10 minutes before" },
	{ value: "60", label: "1 hour before" },
	{ value: "1440", label: "1 day before" },
]

function pad(value: number): string {
	return String(value).padStart(2, "0")
}

function dueAtToDateInput(due: EventDateParts | null): string {
	return due ? `${due.year}-${pad(due.month)}-${pad(due.day)}` : ""
}

function dueAtToTimeInput(due: EventDateParts | null): string {
	if (!due || (due.hour === undefined && due.minute === undefined)) return ""
	return `${pad(due.hour ?? 0)}:${pad(due.minute ?? 0)}`
}

export function inputToDueAt(dateValue: string, timeValue: string, timeZone?: string): EventDateParts | null {
	const date = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dateValue)
	if (!date) return null
	const due: EventDateParts = { year: +date[1], month: +date[2], day: +date[3] }
	if (!timeValue) return due
	const time = /^(\d{2}):(\d{2})$/.exec(timeValue)
	if (!time) return null
	return {
		...due,
		hour: +time[1],
		minute: +time[2],
		timeZone: timeZone ?? Intl.DateTimeFormat().resolvedOptions().timeZone,
	}
}

function parseTags(value: string): string[] {
	const tags: string[] = []
	for (const part of value.split(",")) {
		const trimmed = part.trim()
		if (trimmed && !tags.includes(trimmed)) tags.push(trimmed)
	}
	return tags
}

function dependencyTitle(todoById: Map<number, TodoItem>, id: number): string {
	return todoById.get(id)?.title ?? `#${id}`
}

function dependencyGraph(todos: TodoItem[]): Map<number, number[]> {
	return new Map(todos.map((todo) => [todo.id, todo.dependencyIds]))
}

function reachesDependency(graph: Map<number, number[]>, fromId: number, targetId: number): boolean {
	const seen = new Set<number>()
	const stack = [...(graph.get(fromId) ?? [])]
	while (stack.length) {
		const next = stack.pop()
		if (next === undefined) continue
		if (next === targetId) return true
		if (seen.has(next)) continue
		seen.add(next)
		stack.push(...(graph.get(next) ?? []))
	}
	return false
}

export function todoIsBlocked(todo: TodoItem, todoById: Map<number, TodoItem>): boolean {
	return !todo.done && todo.dependencyIds.some((id) => !todoById.get(id)?.done)
}

export function todoMatchesSearch(todo: TodoItem, query: string): boolean {
	const needle = query.trim().toLocaleLowerCase()
	if (!needle) return true
	return [
		todo.title,
		todo.description,
		todo.tags.join(" "),
		dueAtToDateInput(todo.dueAt),
		dueAtToTimeInput(todo.dueAt),
	]
		.join(" ")
		.toLocaleLowerCase()
		.includes(needle)
}

export function todoDisplayOrder(
	todos: TodoItem[],
	todoById: Map<number, TodoItem>,
	section: TodoSection = "open",
	query = "",
): TodoItem[] {
	return todos
		.filter((todo) => {
			if (section === "archived") return todo.archivedAt !== null
			if (todo.archivedAt !== null) return false
			return section === "completed" ? todo.done : !todo.done
		})
		.filter((todo) => todoMatchesSearch(todo, query))
		.sort(
			(a, b) =>
				(section === "open" ? Number(todoIsBlocked(a, todoById)) - Number(todoIsBlocked(b, todoById)) : 0) ||
				a.sortOrder - b.sortOrder ||
				a.id - b.id,
		)
}

export function sortOrderAfterDrop(items: TodoItem[], movedId: number, todoById: Map<number, TodoItem>): number | null {
	const moved = items.find((todo) => todo.id === movedId)
	if (!moved) return null
	const blocked = todoIsBlocked(moved, todoById)
	const group = items.filter((todo) => todoIsBlocked(todo, todoById) === blocked)
	const index = group.findIndex((todo) => todo.id === movedId)
	if (index < 0) return null
	const previous = group[index - 1]?.sortOrder
	const next = group[index + 1]?.sortOrder
	if (previous === undefined && next === undefined) return moved.sortOrder
	if (previous === undefined) return next - SORT_ORDER_STEP
	if (next === undefined) return previous + SORT_ORDER_STEP
	return previous + (next - previous) / 2
}

function recurrenceChoice(recurrence: Record<string, unknown> | null): RecurrenceChoice {
	if (!recurrence) return "none"
	const frequency = recurrence.frequency
	if (typeof frequency !== "string" || !RECURRENCE_OPTIONS.some((option) => option.value === frequency))
		return "custom"
	return frequency as RecurrenceChoice
}

export function recurrencePayload(
	choice: RecurrenceChoice,
	interval: number,
	count: number | null,
	original: Record<string, unknown> | null,
): Record<string, unknown> | null {
	if (choice === "none") return null
	if (choice === "custom") return original
	const value = original?.frequency === choice ? { ...original } : {}
	value["@type"] = "RecurrenceRule"
	value.frequency = choice
	if (interval === 1) delete value.interval
	else value.interval = interval
	if (count === null) delete value.count
	else value.count = count
	return value
}

interface SortableTodoRowProps {
	todo: TodoItem
	blockedBy: string[]
	reorderable: boolean
	onToggle: () => void
	onEdit: () => void
	onDelete: () => void
}

function SortableTodoRow({ todo, blockedBy, reorderable, onToggle, onEdit, onDelete }: SortableTodoRowProps) {
	const { attributes, listeners, setNodeRef, transform, transition, isDragging } = useSortable({
		id: todo.id,
		disabled: !reorderable,
	})
	const style: CSSProperties = { transform: CSS.Transform.toString(transform), transition }
	const blocked = blockedBy.length > 0
	const archived = todo.archivedAt !== null
	const explanation = blocked ? `Blocked until ${blockedBy.join(", ")}` : archived ? "Archived" : undefined

	return (
		<div
			ref={setNodeRef}
			style={style}
			className={`todo-row${blocked ? " blocked" : ""}${todo.done ? " done" : ""}${isDragging ? " dragging" : ""}`}
		>
			<Checkbox
				checked={todo.done}
				disabled={archived || (blocked && !todo.done)}
				aria-label={`${todo.done ? "Reopen" : "Complete"} ${todo.title}${explanation ? `. ${explanation}` : ""}`}
				onChange={onToggle}
			/>
			<button
				type="button"
				className="todo-title"
				onClick={onEdit}
				title={reorderable ? "Drag to reorder; click to edit" : explanation}
				{...(reorderable ? attributes : {})}
				{...(reorderable ? listeners : {})}
			>
				<span>{todo.title}</span>
				{explanation ? <span className="sr-only">. {explanation}</span> : null}
			</button>
			<IconButton aria-label={`Edit ${todo.title}`} onClick={onEdit}>
				<Pencil size={17} />
			</IconButton>
			<IconButton aria-label={`Delete ${todo.title}`} tone="danger" onClick={onDelete}>
				<Trash2 size={17} />
			</IconButton>
		</div>
	)
}

export function TodosView() {
	const queryClient = useQueryClient()
	const todosQuery = useQuery({ queryKey: TODOS_KEY, queryFn: () => clara.todos.list({ archived: "all" }) })
	const todos = todosQuery.data?.todos ?? []
	const todoById = new Map(todos.map((todo) => [todo.id, todo]))
	const graph = dependencyGraph(todos)

	const [section, setSection] = useState<TodoSection>("open")
	const [search, setSearch] = useState("")
	const [editingId, setEditingId] = useState<number | null>(null)
	const [title, setTitle] = useState("")
	const [description, setDescription] = useState("")
	const [priority, setPriority] = useState<TodoItem["priority"]>("normal")
	const [tagsInput, setTagsInput] = useState("")
	const [dependencyIds, setDependencyIds] = useState<number[]>([])
	const [dueDateInput, setDueDateInput] = useState("")
	const [dueTimeInput, setDueTimeInput] = useState("")
	const [dueTimeZone, setDueTimeZone] = useState<string | undefined>()
	const [reminderInput, setReminderInput] = useState("off")
	const [metadata, setMetadata] = useState<Record<string, unknown>>({})
	const [recurrence, setRecurrence] = useState<RecurrenceChoice>("none")
	const [recurrenceInterval, setRecurrenceInterval] = useState("1")
	const [recurrenceCount, setRecurrenceCount] = useState("")
	const [originalRecurrence, setOriginalRecurrence] = useState<Record<string, unknown> | null>(null)
	const [notice, setNotice] = useState<{ text: string; error?: boolean } | null>(null)
	const [formOpen, setFormOpen] = useState(false)
	const [orderOverride, setOrderOverride] = useState<{
		scope: string
		serverSignature: string
		ids: number[]
	} | null>(null)

	const sensors = useSensors(
		useSensor(PointerSensor, { activationConstraint: { distance: 6 } }),
		useSensor(KeyboardSensor, { coordinateGetter: sortableKeyboardCoordinates }),
	)
	const invalidate = () => queryClient.invalidateQueries({ queryKey: TODOS_KEY })

	function resetEditor() {
		setTitle("")
		setDescription("")
		setPriority("normal")
		setTagsInput("")
		setDependencyIds([])
		setDueDateInput("")
		setDueTimeInput("")
		setDueTimeZone(undefined)
		setReminderInput("off")
		setMetadata({})
		setRecurrence("none")
		setRecurrenceInterval("1")
		setRecurrenceCount("")
		setOriginalRecurrence(null)
		setNotice(null)
	}

	function startNew() {
		setEditingId(null)
		resetEditor()
		setFormOpen(true)
	}

	function startEdit(todo: TodoItem) {
		setEditingId(todo.id)
		setTitle(todo.title)
		setDescription(todo.description)
		setPriority(todo.priority)
		setTagsInput(todo.tags.join(", "))
		setDependencyIds(todo.dependencyIds)
		setDueDateInput(dueAtToDateInput(todo.dueAt))
		setDueTimeInput(dueAtToTimeInput(todo.dueAt))
		setDueTimeZone(todo.dueAt?.timeZone)
		setMetadata(todo.metadata)
		const reminder = todo.metadata.reminderMinutesBefore
		setReminderInput(typeof reminder === "number" ? String(reminder) : "off")
		setRecurrence(recurrenceChoice(todo.recurrence))
		setRecurrenceInterval(String(typeof todo.recurrence?.interval === "number" ? todo.recurrence.interval : 1))
		setRecurrenceCount(typeof todo.recurrence?.count === "number" ? String(todo.recurrence.count) : "")
		setOriginalRecurrence(todo.recurrence)
		setNotice(null)
		setFormOpen(true)
	}

	const saveMutation = useMutation({
		mutationFn: async () => {
			if (!title.trim()) throw new Error("Title is required")
			if (dueTimeInput && !dueDateInput) throw new Error("Choose a due date before adding a time")
			const dueAt = dueDateInput ? inputToDueAt(dueDateInput, dueTimeInput, dueTimeZone) : null
			if (dueDateInput && !dueAt) throw new Error("Choose a valid due date and time")
			if (reminderInput !== "off" && !dueTimeInput) throw new Error("Choose a due time before adding a reminder")
			if (recurrence !== "none" && !dueDateInput) throw new Error("Choose a due date before making this repeat")
			const interval = Number(recurrenceInterval)
			if (!Number.isInteger(interval) || interval < 1) throw new Error("Repeat interval must be positive")
			const count = recurrenceCount ? Number(recurrenceCount) : null
			if (count !== null && (!Number.isInteger(count) || count < 1))
				throw new Error("Repeat count must be positive")
			if (editingId !== null) {
				const cycleId = dependencyIds.find((id) => reachesDependency(graph, id, editingId))
				if (cycleId !== undefined)
					throw new Error(`${dependencyTitle(todoById, cycleId)} already depends on this todo`)
			}
			const nextMetadata = { ...metadata }
			delete nextMetadata.reminderMinutesBefore
			if (reminderInput !== "off") nextMetadata.reminderMinutesBefore = Number(reminderInput)
			const input: TodoItemInput = {
				title: title.trim(),
				description: description.trim(),
				priority,
				tags: parseTags(tagsInput),
				dependencyIds,
				dueAt,
				metadata: nextMetadata,
				recurrence: recurrencePayload(recurrence, interval, count, originalRecurrence),
			}
			return editingId === null ? clara.todos.create(input) : clara.todos.update(editingId, input)
		},
		onSuccess: async () => {
			setNotice({ text: editingId === null ? "Todo added" : "Todo updated" })
			setFormOpen(false)
			await invalidate()
		},
		onError: (error) => setNotice({ text: error instanceof Error ? error.message : String(error), error: true }),
	})

	const toggleMutation = useMutation({
		mutationFn: (todo: TodoItem) => clara.todos.update(todo.id, { done: !todo.done }),
		onSuccess: invalidate,
		onError: (error) => setNotice({ text: error instanceof Error ? error.message : String(error), error: true }),
	})

	const archiveMutation = useMutation({
		mutationFn: ({ id, archived }: { id: number; archived: boolean }) => clara.todos.update(id, { archived }),
		onSuccess: async (_item, variables) => {
			setNotice({ text: variables.archived ? "Todo archived" : "Todo restored" })
			setFormOpen(false)
			await invalidate()
		},
		onError: (error) => setNotice({ text: error instanceof Error ? error.message : String(error), error: true }),
	})

	const removeMutation = useMutation({
		mutationFn: (id: number) => clara.todos.remove(id),
		onSuccess: async () => {
			setNotice({ text: "Todo deleted" })
			setFormOpen(false)
			await invalidate()
		},
		onError: (error) => setNotice({ text: error instanceof Error ? error.message : String(error), error: true }),
	})

	const reorderMutation = useMutation({
		mutationFn: ({ id, sortOrder }: { id: number; sortOrder: number }) => clara.todos.update(id, { sortOrder }),
		onSuccess: invalidate,
		onError: (error) => {
			setOrderOverride(null)
			setNotice({ text: error instanceof Error ? error.message : String(error), error: true })
		},
	})

	function requestRemove(todo: TodoItem) {
		if (window.confirm(`Delete “${todo.title}”? This removes it from Clara and every paired device.`))
			removeMutation.mutate(todo.id)
	}

	function submit(event: FormEvent) {
		event.preventDefault()
		saveMutation.mutate()
	}

	const visible = todoDisplayOrder(todos, todoById, section, search)
	const serverSignature = visible.map((todo) => `${todo.id}:${todo.sortOrder}`).join("|")
	const orderScope = `${section}:${search.trim().toLocaleLowerCase()}`
	const activeOverride =
		orderOverride?.scope === orderScope && orderOverride.serverSignature === serverSignature ? orderOverride : null
	const visibleById = new Map(visible.map((todo) => [todo.id, todo]))
	const orderedVisible = activeOverride
		? activeOverride.ids.map((id) => visibleById.get(id)).filter((todo): todo is TodoItem => Boolean(todo))
		: visible
	const canReorder = section === "open" && !search.trim()
	const dependencyOptions = todos.filter(
		(todo) => todo.id !== editingId && (todo.archivedAt === null || dependencyIds.includes(todo.id)),
	)
	const editedTodo = editingId === null ? null : (todoById.get(editingId) ?? null)
	const reminderOptions =
		reminderInput === "off" || REMINDER_OPTIONS.some((option) => option.value === reminderInput)
			? REMINDER_OPTIONS
			: [...REMINDER_OPTIONS, { value: reminderInput, label: `${reminderInput} minutes before` }]
	const advancedRecurrence = originalRecurrence
		? Object.keys(originalRecurrence).some((key) => !SIMPLE_RECURRENCE_FIELDS.has(key))
		: false

	function toggleDependency(id: number) {
		if (editingId !== null && reachesDependency(graph, id, editingId)) return
		setDependencyIds((current) =>
			current.includes(id) ? current.filter((entry) => entry !== id) : [...current, id],
		)
	}

	function changeDueDate(value: string) {
		setDueDateInput(value)
		if (value) return
		setDueTimeInput("")
		setDueTimeZone(undefined)
		setReminderInput("off")
		setRecurrence("none")
	}

	function changeDueTime(value: string) {
		setDueTimeInput(value)
		if (!value) setReminderInput("off")
	}

	function finishDrag(event: DragEndEvent) {
		if (!event.over || event.active.id === event.over.id || !canReorder) return
		const from = orderedVisible.findIndex((todo) => todo.id === event.active.id)
		const to = orderedVisible.findIndex((todo) => todo.id === event.over?.id)
		if (from < 0 || to < 0) return
		if (todoIsBlocked(orderedVisible[from], todoById) !== todoIsBlocked(orderedVisible[to], todoById)) {
			setNotice({ text: "Blocked todos stay below todos that are ready", error: true })
			return
		}
		const reordered = arrayMove(orderedVisible, from, to)
		const sortOrder = sortOrderAfterDrop(reordered, orderedVisible[from].id, todoById)
		if (sortOrder === null || sortOrder === orderedVisible[from].sortOrder) return
		setOrderOverride({ scope: orderScope, serverSignature, ids: reordered.map((todo) => todo.id) })
		reorderMutation.mutate({ id: orderedVisible[from].id, sortOrder })
	}

	if (todosQuery.isLoading) return <LoadingPane label="Loading todos" />
	if (todosQuery.isError) return <ErrorPane error={todosQuery.error} onRetry={() => void todosQuery.refetch()} />

	return (
		<div className="todo-screen">
			<div className="todo-head">
				<SegmentedControl
					value={section}
					onChange={(value) => setSection(value as TodoSection)}
					data={[
						{ label: "Open", value: "open" },
						{ label: "Completed", value: "completed" },
						{ label: "Archived", value: "archived" },
					]}
				/>
				<Button leftIcon={<Plus size={15} />} onClick={startNew}>
					New
				</Button>
			</div>

			<TextInput
				value={search}
				onChange={setSearch}
				type="search"
				aria-label="Search todos"
				placeholder="Search todos"
				leftIcon={<Search size={15} />}
				className="todo-search"
			/>

			{notice ? (
				<div
					className={`status-banner${notice.error ? " error" : ""}`}
					role={notice.error ? "alert" : "status"}
				>
					{notice.text}
				</div>
			) : null}

			{orderedVisible.length === 0 ? (
				<div className="todo-empty">
					<Text weight={700}>
						{search ? "No matching todos" : section === "open" ? "Nothing waiting" : "Nothing here"}
					</Text>
					<Text tone="dimmed" size="sm">
						{search
							? "Try another search."
							: section === "open"
								? "Add a todo when something needs doing."
								: ""}
					</Text>
				</div>
			) : (
				<DndContext sensors={sensors} collisionDetection={closestCenter} onDragEnd={finishDrag}>
					<SortableContext
						items={orderedVisible.map((todo) => todo.id)}
						strategy={verticalListSortingStrategy}
					>
						<div className="todo-list" aria-label={`${section} todos`}>
							{orderedVisible.map((todo) => {
								const blockedBy = todo.dependencyIds
									.filter((id) => !todoById.get(id)?.done)
									.map((id) => dependencyTitle(todoById, id))
								return (
									<SortableTodoRow
										key={todo.id}
										todo={todo}
										blockedBy={blockedBy}
										reorderable={canReorder}
										onToggle={() => toggleMutation.mutate(todo)}
										onEdit={() => startEdit(todo)}
										onDelete={() => requestRemove(todo)}
									/>
								)
							})}
						</div>
					</SortableContext>
				</DndContext>
			)}

			<Sheet
				opened={formOpen}
				onClose={() => setFormOpen(false)}
				position="bottom"
				size="auto"
				title={editingId === null ? "New todo" : "Edit todo"}
				withCloseButton
			>
				<form onSubmit={submit} className="todo-form">
					<TextInput
						label="Title"
						value={title}
						onChange={setTitle}
						placeholder="What needs doing?"
						required
					/>
					<Textarea
						label="Details"
						value={description}
						onChange={setDescription}
						placeholder="Optional notes"
						autosize
						minRows={2}
						maxRows={5}
					/>

					<div className="todo-form-section">
						<Text size="sm" weight={700}>
							Schedule
						</Text>
						<div className="todo-form-row todo-schedule-row">
							<TextInput label="Due date" type="date" value={dueDateInput} onChange={changeDueDate} />
							<TextInput
								label="Time"
								type="time"
								value={dueTimeInput}
								onChange={changeDueTime}
								disabled={!dueDateInput}
							/>
							<Select
								label="Reminder"
								value={reminderInput}
								onChange={setReminderInput}
								data={reminderOptions}
								disabled={!dueTimeInput}
							/>
						</div>
						<div className="todo-form-row">
							<Select
								label="Repeat"
								value={recurrence}
								onChange={(value) => setRecurrence(value as RecurrenceChoice)}
								data={[
									...RECURRENCE_OPTIONS,
									...(recurrence === "custom" ? [{ value: "custom", label: "Custom schedule" }] : []),
								]}
								disabled={!dueDateInput}
							/>
							{recurrence !== "none" && recurrence !== "custom" ? (
								<>
									<TextInput
										label="Every"
										type="number"
										value={recurrenceInterval}
										onChange={setRecurrenceInterval}
									/>
									<TextInput
										label="Occurrences"
										type="number"
										value={recurrenceCount}
										onChange={setRecurrenceCount}
										placeholder="No limit"
									/>
								</>
							) : null}
						</div>
						{advancedRecurrence && recurrence !== "none" ? (
							<Text size="xs" tone="dimmed">
								Advanced recurrence details will be preserved.
							</Text>
						) : null}
					</div>

					<div className="todo-form-section">
						<Text size="sm" weight={700}>
							Organization
						</Text>
						<TextInput
							label="Tags"
							value={tagsInput}
							onChange={setTagsInput}
							placeholder="comma, separated"
						/>
						{dependencyOptions.length ? (
							<details className="todo-dependencies" open={dependencyIds.length > 0}>
								<summary>
									Blocked until{dependencyIds.length ? ` · ${dependencyIds.length} selected` : ""}
								</summary>
								<div className="todo-dependency-list">
									{dependencyOptions.map((todo) => {
										const blockedByCycle =
											editingId !== null && reachesDependency(graph, todo.id, editingId)
										return (
											<label
												className={`todo-dependency-option${blockedByCycle ? " disabled" : ""}`}
												key={todo.id}
											>
												<Checkbox
													checked={dependencyIds.includes(todo.id)}
													disabled={blockedByCycle}
													onChange={() => toggleDependency(todo.id)}
												/>
												<span className={todo.done ? "todo-done" : undefined}>
													{todo.title}
												</span>
												{blockedByCycle ? (
													<span className="sr-only"> would create a cycle</span>
												) : null}
											</label>
										)
									})}
								</div>
							</details>
						) : null}
					</div>

					{notice?.error ? <Text className="todo-form-error">{notice.text}</Text> : null}
					<div className="todo-form-actions">
						<Button type="submit" loading={saveMutation.isPending}>
							Save
						</Button>
						<div className="todo-form-secondary-actions">
							{editedTodo ? (
								<Button
									variant="subtle"
									leftIcon={
										editedTodo.archivedAt === null ? (
											<Archive size={15} />
										) : (
											<ArchiveRestore size={15} />
										)
									}
									loading={archiveMutation.isPending}
									onClick={() =>
										archiveMutation.mutate({
											id: editedTodo.id,
											archived: editedTodo.archivedAt === null,
										})
									}
								>
									{editedTodo.archivedAt === null ? "Archive" : "Restore"}
								</Button>
							) : null}
							{editedTodo ? (
								<Button
									tone="danger"
									variant="subtle"
									leftIcon={<Trash2 size={15} />}
									loading={removeMutation.isPending}
									onClick={() => requestRemove(editedTodo)}
								>
									Delete
								</Button>
							) : null}
						</div>
					</div>
				</form>
			</Sheet>
		</div>
	)
}

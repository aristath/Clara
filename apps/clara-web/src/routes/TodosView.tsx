import { RecurrenceEditor } from "../components/RecurrenceEditor"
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
import { useComputedColorScheme } from "@mantine/core"
import type { TodoItem, TodoItemInput } from "@clara/shared"
import { useMutation, useQuery, useInfiniteQuery, useQueryClient } from "@tanstack/react-query"
import { Archive, ArchiveRestore, Pencil, Plus, Search, Trash2 } from "lucide-react"
import { FormEvent, type CSSProperties, useState } from "react"
import { clara } from "../client"
import { ErrorPane, LoadingPane } from "../components/DataState"
import { Button, Checkbox, IconButton, SegmentedControl, Select, Sheet, Text, Textarea, TextInput } from "../ui"
import { REMINDER_OPTIONS } from "./schedule"
import { todoTagColors } from "./todo-tag-colors"
import "./todos.css"

const TODOS_KEY = ["todos"] as const
import {
	dueAtToDateInput,
	dueAtToTimeInput,
	inputToDueAt,
	parseTags,
	dependencyTitle,
	dependencyGraph,
	reachesDependency,
	todoIsBlocked,
	sortOrderAfterDrop,
	todoDependencyPatchAfterDrop,
	todoOverviewRows,
	type TodoSection,
	type TodoOverviewGraph,
} from "../features/todos/todo-utils"
export {
	todoIsBlocked,
	type TodoDropPatch,
	type TodoDropIntent,
	type TodoOverviewGraph,
	type TodoOverviewRow,
	inputToDueAt,
	sortOrderAfterDrop,
	todoDependencyPatchAfterDrop,
	todoDisplayOrder,
	todoMatchesSearch,
	todoOverviewRows,
	TODO_NEST_THRESHOLD_PX,
} from "../features/todos/todo-utils"

interface SortableTodoRowProps {
	todo: TodoItem
	graph: TodoOverviewGraph
	blockedBy: string[]
	reorderable: boolean
	onToggle: () => void
	onEdit: () => void
	onDelete: () => void
}

function SortableTodoRow({ todo, graph, blockedBy, reorderable, onToggle, onEdit, onDelete }: SortableTodoRowProps) {
	const colorScheme = useComputedColorScheme("dark")
	const { attributes, listeners, setNodeRef, transform, transition, isDragging } = useSortable({
		id: todo.id,
		disabled: !reorderable,
	})
	const tagColors = todoTagColors(todo.tags[0], colorScheme === "light" ? "latte" : "mocha")
	const style = {
		transform: CSS.Transform.toString(transform),
		transition,
		backgroundColor: tagColors?.container,
		color: tagColors?.content,
		"--todo-depth": graph.depth,
	} as CSSProperties & { "--todo-depth": number }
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
	const [section, setSection] = useState<TodoSection>("open")
	const [search, setSearch] = useState("")
	// The editor and dependency graph need the active set; archive bodies stay lazy.
	const todosQuery = useQuery({
		queryKey: TODOS_KEY,
		refetchInterval: (query) => (query.state.error || query.state.data?.warnings.length ? 3000 : false),
		queryFn: async () => {
			const items = new Map<number, TodoItem>(),
				related = new Map<number, TodoItem>(),
				warnings: string[] = []
			let cursor: string | undefined
			do {
				const page = await clara.todos.list({ archived: false, limit: 500, cursor, related: true })
				for (const item of page.todos) items.set(item.id, item)
				for (const item of page.related ?? []) related.set(item.id, item)
				warnings.push(...(page.warnings ?? []))
				cursor = page.nextCursor ?? undefined
			} while (cursor)
			return { todos: [...items.values()], related: [...related.values()], warnings }
		},
	})
	const archiveQuery = useInfiniteQuery({
		queryKey: [...TODOS_KEY, "archive", search],
		enabled: section === "archived",
		refetchInterval: (query) =>
			query.state.error || query.state.data?.pages.some((page) => page.warnings?.length) ? 3000 : false,
		initialPageParam: undefined as string | undefined,
		queryFn: ({ pageParam }: { pageParam: string | undefined }) =>
			clara.todos.list({ archived: true, limit: 100, cursor: pageParam, displayQuery: search, related: true }),
		getNextPageParam: (page) => page.nextCursor ?? undefined,
	})
	const todos = [
		...new Map(
			[...(todosQuery.data?.todos ?? []), ...(archiveQuery.data?.pages.flatMap((page) => page.todos) ?? [])].map(
				(item) => [item.id, item],
			),
		).values(),
	]
	const related = [
		...(todosQuery.data?.related ?? []),
		...(archiveQuery.data?.pages.flatMap((page) => page.related ?? []) ?? []),
	]
	const todoById = new Map([...related, ...todos].map((todo) => [todo.id, todo]))
	const graph = dependencyGraph([...todoById.values()])
	const storageWarnings = [
		...(todosQuery.data?.warnings ?? []),
		...(archiveQuery.data?.pages.flatMap((page) => page.warnings ?? []) ?? []),
	]

	const [editingId, setEditingId] = useState<number | null>(null)
	const [title, setTitle] = useState("")
	const [description, setDescription] = useState("")
	const [priority, setPriority] = useState<TodoItem["priority"]>("normal")
	const [tagsInput, setTagsInput] = useState("")
	const [dependencyIds, setDependencyIds] = useState<number[]>([])
	const [dueDateInput, setDueDateInput] = useState("")
	const [dueTimeInput, setDueTimeInput] = useState("")
	const [reminderInput, setReminderInput] = useState("off")
	const [metadata, setMetadata] = useState<Record<string, unknown>>({})
	const [recurrence, setRecurrence] = useState<Record<string, unknown> | null>(null)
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
		setReminderInput("off")
		setMetadata({})
		setRecurrence(null)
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
		setMetadata(todo.metadata)
		const reminder = todo.metadata.reminderMinutesBefore
		setReminderInput(typeof reminder === "number" ? String(reminder) : "off")
		setRecurrence(todo.recurrence)
		setNotice(null)
		setFormOpen(true)
	}

	const saveMutation = useMutation({
		mutationFn: async () => {
			if (!title.trim()) throw new Error("Title is required")
			if (dueTimeInput && !dueDateInput) throw new Error("Choose a due date before adding a time")
			const dueAt = dueDateInput ? inputToDueAt(dueDateInput, dueTimeInput) : null
			if (dueDateInput && !dueAt) throw new Error("Choose a valid due date and time")
			if (reminderInput !== "off" && !dueTimeInput) throw new Error("Choose a due time before adding a reminder")
			if (recurrence && !dueDateInput) throw new Error("Choose a due date before making this repeat")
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
				recurrence,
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
		mutationFn: ({ id, sortOrder, dependencyIds }: { id: number; sortOrder: number; dependencyIds?: number[] }) =>
			clara.todos.update(id, dependencyIds ? { sortOrder, dependencyIds } : { sortOrder }),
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

	const visibleRows = todoOverviewRows(todos, todoById, section, search)
	const visible = visibleRows.map((row) => row.todo)
	const overviewById = new Map(visibleRows.map((row) => [row.todo.id, row]))
	const serverSignature = visible.map((todo) => `${todo.id}:${todo.sortOrder}`).join("|")
	const orderScope = `${section}:${search.trim().toLocaleLowerCase()}`
	const activeOverride =
		orderOverride?.scope === orderScope && orderOverride.serverSignature === serverSignature ? orderOverride : null
	const visibleById = new Map(visible.map((todo) => [todo.id, todo]))
	const orderedVisible = activeOverride
		? activeOverride.ids.map((id) => visibleById.get(id)).filter((todo): todo is TodoItem => Boolean(todo))
		: visible
	const orderedVisibleRows = orderedVisible.map((todo) => ({
		todo,
		graph: overviewById.get(todo.id)?.graph ?? {
			depth: 0,
			hasParent: false,
			hasChildren: false,
			hiddenBlockerCount: 0,
		},
		activeParentId: overviewById.get(todo.id)?.activeParentId ?? null,
	}))
	const canReorder = section === "open" && !search.trim()
	const dependencyOptions = [...todoById.values()].filter(
		(todo) => todo.id !== editingId && (todo.archivedAt === null || dependencyIds.includes(todo.id)),
	)
	const editedTodo = editingId === null ? null : (todoById.get(editingId) ?? null)
	const reminderOptions =
		reminderInput === "off" || REMINDER_OPTIONS.some((option) => option.value === reminderInput)
			? REMINDER_OPTIONS
			: [...REMINDER_OPTIONS, { value: reminderInput, label: `${reminderInput} minutes before` }]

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
		setReminderInput("off")
		setRecurrence(null)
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
		const reordered = arrayMove(orderedVisible, from, to)
		const dependencyPatch = todoDependencyPatchAfterDrop(
			reordered,
			orderedVisible[from].id,
			todoById,
			new Map(orderedVisibleRows.map((row) => [row.todo.id, row.activeParentId])),
			event.delta.x,
		)
		if (dependencyPatch && "error" in dependencyPatch) {
			setNotice({ text: dependencyPatch.error, error: true })
			return
		}
		if (dependencyPatch) {
			setOrderOverride({ scope: orderScope, serverSignature, ids: reordered.map((todo) => todo.id) })
			reorderMutation.mutate({ id: orderedVisible[from].id, ...dependencyPatch })
			return
		}
		if (todoIsBlocked(orderedVisible[from], todoById) !== todoIsBlocked(orderedVisible[to], todoById)) {
			setNotice({ text: "Blocked todos stay below todos that are ready", error: true })
			return
		}
		const fromParent = overviewById.get(orderedVisible[from].id)?.activeParentId ?? null
		const toParent = overviewById.get(orderedVisible[to].id)?.activeParentId ?? null
		if (fromParent !== toParent) {
			setNotice({ text: "Tasks stay under the blocker shown in the overview", error: true })
			return
		}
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

			{storageWarnings.length > 0 ? (
				<div role="alert" className="status-banner error">
					Some todos could not be read. Their files are preserved; retry after storage recovers.
				</div>
			) : null}
			{section === "archived" && archiveQuery.isPending ? <LoadingPane label="Loading archived todos" /> : null}
			{section === "archived" && archiveQuery.isError ? (
				<ErrorPane error={archiveQuery.error} onRetry={() => void archiveQuery.refetch()} />
			) : null}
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
							{orderedVisibleRows.map(({ todo, graph }) => {
								const blockedBy = todo.dependencyIds
									.filter((id) => !todoById.get(id)?.done)
									.map((id) => dependencyTitle(todoById, id))
								return (
									<SortableTodoRow
										key={todo.id}
										todo={todo}
										graph={graph}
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

			{section === "archived" && archiveQuery.hasNextPage ? (
				<Button disabled={archiveQuery.isFetchingNextPage} onClick={() => void archiveQuery.fetchNextPage()}>
					Load more archived todos
				</Button>
			) : null}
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
								step="any"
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

						<RecurrenceEditor
							key={editingId ?? "new"}
							value={recurrence}
							onChange={setRecurrence}
							disabled={!dueDateInput}
						/>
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

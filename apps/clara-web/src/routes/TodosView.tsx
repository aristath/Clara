import { ArrowRight, Link2, Pencil, Plus, RefreshCw, Trash2 } from "lucide-react"
import { FormEvent, useState } from "react"
import type { EventDateParts, TodoItem, TodoItemInput, TodoPriority } from "@clara/shared"
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query"
import { clara } from "../client"
import { ErrorPane, LoadingPane } from "../components/DataState"
import { DATE_LOCALE } from "../format"
import {
	Badge,
	Button,
	Checkbox,
	IconButton,
	SegmentedControl,
	Select,
	Sheet,
	Text,
	Textarea,
	TextInput,
	type BadgeTone,
} from "../ui"
import "./todos.css"

const TODOS_KEY = ["todos"] as const

type TodoFilter = "all" | "open" | "done"

const PRIORITY_OPTIONS: { value: TodoPriority; label: string }[] = [
	{ value: "low", label: "Low" },
	{ value: "normal", label: "Normal" },
	{ value: "high", label: "High" },
	{ value: "urgent", label: "Urgent" },
]

const PRIORITY_TONE: Record<TodoPriority, BadgeTone> = {
	low: "neutral",
	normal: "active",
	high: "warning",
	urgent: "danger",
}

const DUE_DATE_FORMAT = new Intl.DateTimeFormat(DATE_LOCALE, { weekday: "short", month: "short", day: "numeric" })

function pad(value: number): string {
	return String(value).padStart(2, "0")
}

function dueAtToInput(due: EventDateParts | null): string {
	return due ? `${due.year}-${pad(due.month)}-${pad(due.day)}` : ""
}

function inputToDueAt(value: string): EventDateParts | null {
	const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value)
	if (!match) return null
	return { year: +match[1], month: +match[2], day: +match[3] }
}

function formatDueAt(due: EventDateParts): string {
	const date = new Date(due.year, due.month - 1, due.day)
	return Number.isNaN(date.getTime()) ? `${due.year}-${pad(due.month)}-${pad(due.day)}` : DUE_DATE_FORMAT.format(date)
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

export function todoIsBlocked(todo: TodoItem, todoById: Map<number, TodoItem>): boolean {
	return !todo.done && todo.dependencyIds.some((id) => !todoById.get(id)?.done)
}

export function todoDisplayOrder(todos: TodoItem[], todoById: Map<number, TodoItem>): TodoItem[] {
	const rank = (todo: TodoItem) => (todoIsBlocked(todo, todoById) ? 2 : todo.done ? 1 : 0)
	return [...todos].sort((a, b) => rank(a) - rank(b) || a.sortOrder - b.sortOrder || a.id - b.id)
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

export function TodosView() {
	const queryClient = useQueryClient()
	const todosQuery = useQuery({ queryKey: TODOS_KEY, queryFn: () => clara.todos.list() })

	const [filter, setFilter] = useState<TodoFilter>("open")
	const [editingId, setEditingId] = useState<number | null>(null)
	const [title, setTitle] = useState("")
	const [description, setDescription] = useState("")
	const [priority, setPriority] = useState<TodoPriority>("normal")
	const [tagsInput, setTagsInput] = useState("")
	const [dependencyIds, setDependencyIds] = useState<number[]>([])
	const [dueInput, setDueInput] = useState("")
	const [notice, setNotice] = useState("")
	const [formOpen, setFormOpen] = useState(false)

	const invalidate = () => queryClient.invalidateQueries({ queryKey: TODOS_KEY })

	function startNew() {
		setEditingId(null)
		setTitle("")
		setDescription("")
		setPriority("normal")
		setTagsInput("")
		setDependencyIds([])
		setDueInput("")
		setNotice("")
		setFormOpen(true)
	}

	function startEdit(todo: TodoItem) {
		setEditingId(todo.id)
		setTitle(todo.title)
		setDescription(todo.description)
		setPriority(todo.priority)
		setTagsInput(todo.tags.join(", "))
		setDependencyIds(todo.dependencyIds)
		setDueInput(dueAtToInput(todo.dueAt))
		setNotice("")
		setFormOpen(true)
	}

	const saveMutation = useMutation({
		mutationFn: async () => {
			if (!title.trim()) throw new Error("Title is required")
			const dueAt = dueInput ? inputToDueAt(dueInput) : null
			if (dueInput && !dueAt) throw new Error("Pick a valid due date")
			if (editingId !== null) {
				const graph = dependencyGraph(todosQuery.data?.todos ?? [])
				const cycleId = dependencyIds.find((id) => reachesDependency(graph, id, editingId))
				if (cycleId !== undefined)
					throw new Error(
						`${dependencyTitle(new Map(todos.map((todo) => [todo.id, todo])), cycleId)} already depends on this todo`,
					)
			}
			const input: TodoItemInput = {
				title: title.trim(),
				description: description.trim(),
				priority,
				tags: parseTags(tagsInput),
				dependencyIds,
				dueAt,
			}
			return editingId === null ? clara.todos.create(input) : clara.todos.update(editingId, input)
		},
		onSuccess: async () => {
			setNotice(editingId === null ? "Todo added" : "Todo updated")
			setFormOpen(false)
			await invalidate()
		},
		onError: (error) => setNotice(error instanceof Error ? error.message : String(error)),
	})

	const toggleMutation = useMutation({
		mutationFn: (todo: TodoItem) => clara.todos.update(todo.id, { done: !todo.done }),
		onSuccess: async () => {
			await invalidate()
		},
		onError: (error) => setNotice(error instanceof Error ? error.message : String(error)),
	})

	const removeMutation = useMutation({
		mutationFn: (id: number) => clara.todos.remove(id),
		onSuccess: async () => {
			setNotice("Todo deleted")
			setFormOpen(false)
			await invalidate()
		},
		onError: (error) => setNotice(error instanceof Error ? error.message : String(error)),
	})

	function submit(event: FormEvent) {
		event.preventDefault()
		saveMutation.mutate()
	}

	if (todosQuery.isLoading) return <LoadingPane label="Loading todos" />
	if (todosQuery.isError) return <ErrorPane error={todosQuery.error} onRetry={() => void todosQuery.refetch()} />

	const todos = todosQuery.data?.todos ?? []
	const todoById = new Map(todos.map((todo) => [todo.id, todo]))
	const graph = dependencyGraph(todos)
	const blockedByOpen = (todo: TodoItem) => todo.dependencyIds.filter((id) => !todoById.get(id)?.done)
	const visible = todoDisplayOrder(
		todos.filter((todo) => filter === "all" || (filter === "done" ? todo.done : !todo.done)),
		todoById,
	)
	const visibleDependentsById = new Map<number, TodoItem[]>()
	for (const todo of visible) {
		for (const dependencyId of todo.dependencyIds)
			visibleDependentsById.set(dependencyId, [...(visibleDependentsById.get(dependencyId) ?? []), todo])
	}
	const openCount = todos.filter((todo) => !todo.done).length
	const dependencyOptions = todos.filter((todo) => todo.id !== editingId)

	function toggleDependency(id: number) {
		if (editingId !== null && reachesDependency(graph, id, editingId)) return
		setDependencyIds((current) =>
			current.includes(id) ? current.filter((entry) => entry !== id) : [...current, id],
		)
	}

	return (
		<div className="todo-screen">
			<div className="todo-head">
				<SegmentedControl
					value={filter}
					onChange={(value) => setFilter(value as TodoFilter)}
					data={[
						{ label: "Open", value: "open" },
						{ label: "Done", value: "done" },
						{ label: "All", value: "all" },
					]}
				/>
				<div className="todo-head-actions">
					<IconButton aria-label="Refresh" onClick={() => void todosQuery.refetch()}>
						<RefreshCw size={16} />
					</IconButton>
					<Button leftIcon={<Plus size={15} />} onClick={startNew}>
						New
					</Button>
				</div>
			</div>

			<Text size="xs" tone="dimmed">
				{openCount} open of {todos.length}
			</Text>

			{notice ? (
				<div className={notice.toLowerCase().includes("valid") ? "status-banner error" : "status-banner"}>
					{notice}
				</div>
			) : null}

			<div className="todo-dependency-board">
				<div className="todo-board-head" aria-hidden="true">
					<span>Waits on</span>
					<span>Todo</span>
					<span>Enables</span>
				</div>
				{visible.length === 0 ? (
					<div className="empty-state">
						<Text weight={800}>Nothing here</Text>
						<Text tone="dimmed" size="sm">
							Tap New to add a todo.
						</Text>
					</div>
				) : (
					visible.map((todo) => {
						const openDependencyIds = blockedByOpen(todo)
						const dependents = visibleDependentsById.get(todo.id) ?? []
						return (
							<div
								className={`todo-map-row${openDependencyIds.length ? " blocked" : ""}${todo.done ? " done" : ""}`}
								key={todo.id}
							>
								<div
									className="todo-relation-lane waits-on"
									data-label="Waits on"
									aria-label={`Dependencies for ${todo.title}`}
								>
									{todo.dependencyIds.length ? (
										todo.dependencyIds.map((id) => {
											const dependency = todoById.get(id)
											return (
												<button
													type="button"
													className={`todo-relation-chip${dependency?.done ? " done" : ""}${openDependencyIds.includes(id) ? " open" : ""}`}
													key={id}
													onClick={() => dependency && startEdit(dependency)}
												>
													{dependencyTitle(todoById, id)}
												</button>
											)
										})
									) : (
										<span className="todo-relation-empty">ready</span>
									)}
								</div>

								<div className="todo-node">
									<Checkbox
										checked={todo.done}
										disabled={!todo.done && openDependencyIds.length > 0}
										onChange={() => toggleMutation.mutate(todo)}
									/>
									<button type="button" className="todo-main" onClick={() => startEdit(todo)}>
										<div className="todo-node-title">
											<Text weight={700} className={todo.done ? "todo-done" : undefined}>
												{todo.title}
											</Text>
											{openDependencyIds.length ? (
												<Badge tone="warning" variant="outline">
													blocked
												</Badge>
											) : null}
										</div>
										{todo.description ? (
											<Text size="sm" tone="dimmed" lineClamp={2}>
												{todo.description}
											</Text>
										) : null}
										<div className="todo-badges">
											{todo.priority !== "normal" ? (
												<Badge tone={PRIORITY_TONE[todo.priority]}>{todo.priority}</Badge>
											) : null}
											{todo.dueAt ? (
												<Badge tone="active">due {formatDueAt(todo.dueAt)}</Badge>
											) : null}
											{dependents.length ? (
												<Badge tone="active" variant="outline">
													{dependents.length} shown downstream
												</Badge>
											) : null}
											{todo.tags.map((tag) => (
												<Badge key={tag} tone="neutral" variant="outline">
													{tag}
												</Badge>
											))}
										</div>
									</button>
									<div className="todo-row-actions">
										<IconButton aria-label={`Edit ${todo.title}`} onClick={() => startEdit(todo)}>
											<Pencil size={15} />
										</IconButton>
										<IconButton
											aria-label={`Delete ${todo.title}`}
											tone="danger"
											loading={removeMutation.isPending}
											onClick={() => removeMutation.mutate(todo.id)}
										>
											<Trash2 size={15} />
										</IconButton>
									</div>
								</div>

								<div
									className="todo-relation-lane enables"
									data-label="Enables"
									aria-label={`Todos depending on ${todo.title}`}
								>
									{dependents.length ? (
										dependents.map((dependent) => (
											<button
												type="button"
												className={`todo-relation-chip downstream${dependent.done ? " done" : ""}`}
												key={dependent.id}
												onClick={() => startEdit(dependent)}
											>
												<ArrowRight size={12} />
												{dependent.title}
											</button>
										))
									) : (
										<span className="todo-relation-empty">leaf</span>
									)}
								</div>
							</div>
						)
					})
				)}
			</div>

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
					<div className="todo-form-row">
						<Select
							label="Priority"
							value={priority}
							onChange={(value) => setPriority(value as TodoPriority)}
							data={PRIORITY_OPTIONS}
						/>
						<TextInput label="Due date" type="date" value={dueInput} onChange={setDueInput} />
					</div>
					<TextInput label="Tags" value={tagsInput} onChange={setTagsInput} placeholder="comma, separated" />
					<div className="todo-dependencies">
						<div className="todo-dependencies-title">
							<Link2 size={15} />
							<Text weight={700} size="sm">
								Dependencies
							</Text>
						</div>
						{dependencyOptions.length ? (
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
											<span>
												<Text
													size="sm"
													weight={600}
													className={todo.done ? "todo-done" : undefined}
												>
													{todo.title}
												</Text>
												<Text size="xs" tone="dimmed">
													#{todo.id}
													{blockedByCycle ? " would create a cycle" : ""}
												</Text>
											</span>
										</label>
									)
								})}
							</div>
						) : (
							<Text size="sm" tone="dimmed">
								Create another todo to add a dependency.
							</Text>
						)}
					</div>
					<div className="todo-form-actions">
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

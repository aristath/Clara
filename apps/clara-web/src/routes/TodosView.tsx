import { Pencil, Plus, RefreshCw, Trash2 } from "lucide-react"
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

export function TodosView() {
	const queryClient = useQueryClient()
	const todosQuery = useQuery({ queryKey: TODOS_KEY, queryFn: () => clara.todos.list() })

	const [filter, setFilter] = useState<TodoFilter>("open")
	const [editingId, setEditingId] = useState<number | null>(null)
	const [title, setTitle] = useState("")
	const [description, setDescription] = useState("")
	const [priority, setPriority] = useState<TodoPriority>("normal")
	const [tagsInput, setTagsInput] = useState("")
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
		setDueInput(dueAtToInput(todo.dueAt))
		setNotice("")
		setFormOpen(true)
	}

	const saveMutation = useMutation({
		mutationFn: async () => {
			if (!title.trim()) throw new Error("Title is required")
			const dueAt = dueInput ? inputToDueAt(dueInput) : null
			if (dueInput && !dueAt) throw new Error("Pick a valid due date")
			const input: TodoItemInput = {
				title: title.trim(),
				description: description.trim(),
				priority,
				tags: parseTags(tagsInput),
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
	const visible = todos.filter((todo) => filter === "all" || (filter === "done" ? todo.done : !todo.done))
	const openCount = todos.filter((todo) => !todo.done).length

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

			<div className="todo-list">
				{visible.length === 0 ? (
					<div className="empty-state">
						<Text weight={800}>Nothing here</Text>
						<Text tone="dimmed" size="sm">
							Tap New to add a todo.
						</Text>
					</div>
				) : (
					visible.map((todo) => (
						<div className="todo-item" key={todo.id}>
							<Checkbox checked={todo.done} onChange={() => toggleMutation.mutate(todo)} />
							<button type="button" className="todo-main" onClick={() => startEdit(todo)}>
								<Text weight={600} className={todo.done ? "todo-done" : undefined}>
									{todo.title}
								</Text>
								{todo.description ? (
									<Text size="sm" tone="dimmed" lineClamp={2}>
										{todo.description}
									</Text>
								) : null}
								<div className="todo-badges">
									{todo.priority !== "normal" ? (
										<Badge tone={PRIORITY_TONE[todo.priority]}>{todo.priority}</Badge>
									) : null}
									{todo.dueAt ? <Badge tone="active">due {formatDueAt(todo.dueAt)}</Badge> : null}
									{todo.tags.map((tag) => (
										<Badge key={tag} tone="neutral" variant="outline">
											{tag}
										</Badge>
									))}
								</div>
							</button>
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
					))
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

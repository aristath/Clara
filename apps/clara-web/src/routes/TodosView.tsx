import {
	ActionIcon,
	Badge,
	Button,
	Card,
	Checkbox,
	Group,
	ScrollArea,
	SegmentedControl,
	Select,
	Stack,
	Text,
	Textarea,
	TextInput,
	Title,
	Tooltip,
} from "@mantine/core"
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query"
import { ListChecks, Pencil, Plus, RefreshCw, Trash2, X } from "lucide-react"
import { FormEvent, useState } from "react"
import type { EventDateParts, TodoItem, TodoItemInput, TodoPriority } from "@clara/shared"
import { clara } from "../client"
import { ErrorPane, LoadingPane } from "../components/DataState"

const TODOS_KEY = ["todos"] as const

type TodoFilter = "all" | "open" | "done"

const PRIORITY_OPTIONS: { value: TodoPriority; label: string }[] = [
	{ value: "low", label: "Low" },
	{ value: "normal", label: "Normal" },
	{ value: "high", label: "High" },
	{ value: "urgent", label: "Urgent" },
]

const PRIORITY_COLOR: Record<TodoPriority, string> = {
	low: "gray",
	normal: "blue",
	high: "orange",
	urgent: "red",
}

const DUE_DATE_FORMAT = new Intl.DateTimeFormat(undefined, { weekday: "short", month: "short", day: "numeric" })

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

	function resetForm() {
		setEditingId(null)
		setTitle("")
		setDescription("")
		setPriority("normal")
		setTagsInput("")
		setDueInput("")
	}

	const invalidate = () => queryClient.invalidateQueries({ queryKey: TODOS_KEY })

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
			resetForm()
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
			if (editingId !== null) resetForm()
			await invalidate()
		},
		onError: (error) => setNotice(error instanceof Error ? error.message : String(error)),
	})

	function startEdit(todo: TodoItem) {
		setEditingId(todo.id)
		setTitle(todo.title)
		setDescription(todo.description)
		setPriority(todo.priority)
		setTagsInput(todo.tags.join(", "))
		setDueInput(dueAtToInput(todo.dueAt))
		setNotice("")
	}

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
		<Stack gap="md" h="100%">
			<Group justify="space-between" wrap="nowrap">
				<Group gap="xs" wrap="nowrap">
					<ListChecks size={22} strokeWidth={1.8} />
					<div>
						<Title order={2}>Todos</Title>
						<Text size="xs" c="dimmed">
							{openCount} open of {todos.length}
						</Text>
					</div>
				</Group>
				<Group gap="xs" wrap="nowrap">
					<SegmentedControl
						size="xs"
						value={filter}
						onChange={(value) => setFilter(value)}
						data={[
							{ label: "Open", value: "open" },
							{ label: "Done", value: "done" },
							{ label: "All", value: "all" },
						]}
					/>
					<Tooltip label="Refresh">
						<ActionIcon variant="default" onClick={() => void todosQuery.refetch()} aria-label="Refresh">
							<RefreshCw size={16} />
						</ActionIcon>
					</Tooltip>
				</Group>
			</Group>

			<Card withBorder padding="md">
				<form onSubmit={submit}>
					<Stack gap="sm">
						<Group justify="space-between" wrap="nowrap">
							<Text fw={600}>{editingId === null ? "New todo" : `Editing todo #${editingId}`}</Text>
							{editingId !== null ? (
								<Button size="xs" variant="subtle" leftSection={<X size={14} />} onClick={resetForm}>
									Cancel edit
								</Button>
							) : null}
						</Group>
						<TextInput
							label="Title"
							value={title}
							onChange={(event) => setTitle(event.currentTarget.value)}
							placeholder="What needs doing?"
							required
						/>
						<Textarea
							label="Details"
							value={description}
							onChange={(event) => setDescription(event.currentTarget.value)}
							placeholder="Optional notes"
							autosize
							minRows={1}
							maxRows={4}
						/>
						<Group grow align="flex-start">
							<Select
								label="Priority"
								value={priority}
								onChange={(value) => setPriority(value! ?? "normal")}
								data={PRIORITY_OPTIONS}
								allowDeselect={false}
							/>
							<TextInput
								label="Due date"
								type="date"
								value={dueInput}
								onChange={(event) => setDueInput(event.currentTarget.value)}
							/>
							<TextInput
								label="Tags"
								value={tagsInput}
								onChange={(event) => setTagsInput(event.currentTarget.value)}
								placeholder="comma, separated"
							/>
						</Group>
						<Group justify="space-between">
							<Text size="sm" c={notice ? "blue" : "dimmed"}>
								{notice}
							</Text>
							<Button type="submit" leftSection={<Plus size={16} />} loading={saveMutation.isPending}>
								{editingId === null ? "Add todo" : "Save changes"}
							</Button>
						</Group>
					</Stack>
				</form>
			</Card>

			<ScrollArea style={{ flex: 1 }}>
				<Stack gap="xs">
					{visible.length === 0 ? (
						<Text c="dimmed" ta="center" py="xl">
							No todos here.
						</Text>
					) : (
						visible.map((todo) => (
							<Card key={todo.id} withBorder padding="sm">
								<Group justify="space-between" wrap="nowrap" align="flex-start">
									<Group gap="sm" wrap="nowrap" align="flex-start" style={{ flex: 1, minWidth: 0 }}>
										<Checkbox
											checked={todo.done}
											onChange={() => toggleMutation.mutate(todo)}
											aria-label={todo.done ? "Mark not done" : "Mark done"}
											mt={2}
										/>
										<Stack gap={4} style={{ flex: 1, minWidth: 0 }}>
											<Text
												fw={500}
												td={todo.done ? "line-through" : undefined}
												c={todo.done ? "dimmed" : undefined}
											>
												{todo.title}
											</Text>
											{todo.description ? (
												<Text size="sm" c="dimmed" lineClamp={2}>
													{todo.description}
												</Text>
											) : null}
											<Group gap={6} wrap="wrap">
												{todo.priority !== "normal" ? (
													<Badge
														size="sm"
														color={PRIORITY_COLOR[todo.priority]}
														variant="light"
													>
														{todo.priority}
													</Badge>
												) : null}
												{todo.dueAt ? (
													<Badge size="sm" color="grape" variant="light">
														due {formatDueAt(todo.dueAt)}
													</Badge>
												) : null}
												{todo.tags.map((tag) => (
													<Badge key={tag} size="sm" variant="outline" color="gray">
														{tag}
													</Badge>
												))}
											</Group>
										</Stack>
									</Group>
									<Group gap={4} wrap="nowrap">
										<Tooltip label="Edit">
											<ActionIcon
												variant="subtle"
												onClick={() => startEdit(todo)}
												aria-label="Edit todo"
											>
												<Pencil size={16} />
											</ActionIcon>
										</Tooltip>
										<Tooltip label="Delete">
											<ActionIcon
												variant="subtle"
												color="red"
												onClick={() => removeMutation.mutate(todo.id)}
												aria-label="Delete todo"
											>
												<Trash2 size={16} />
											</ActionIcon>
										</Tooltip>
									</Group>
								</Group>
							</Card>
						))
					)}
				</Stack>
			</ScrollArea>
		</Stack>
	)
}

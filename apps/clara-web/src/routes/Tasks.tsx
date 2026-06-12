import {
	ActionIcon,
	Badge,
	Button,
	Card,
	Code,
	Group,
	ScrollArea,
	SegmentedControl,
	Stack,
	Text,
	Title,
	Tooltip,
} from "@mantine/core"
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query"
import { Check, CircleStop, Play, RefreshCw, RotateCcw, Save, SquarePen, Trash2 } from "lucide-react"
import { useEffect, useMemo, useRef, useState } from "react"
import {
	applyTaskRunEvent,
	errorMessage,
	initialTaskRunViewState,
	isAbortError,
	omit,
	readTaskRunStream,
	readTaskScheduleFromMarkdown,
	updateTaskScheduleMarkdown,
	type DefinitionLintResult,
	type RunMode,
	type TaskDefinitionEntry,
	type TaskPayload,
	type TaskRunViewState,
} from "@clara/shared"
import { clara } from "../client"
import { CodeEditor } from "../components/CodeEditor"
import { ErrorPane, LoadingPane } from "../components/DataState"
import { FolderFilesPane, FolderMetaForm } from "../components/FolderTaskEditor"
import { ScheduleEditor } from "../components/ScheduleEditor"
import { queryKeys } from "../query-keys"

const runModes: { label: string; value: RunMode }[] = [
	{ label: "Fast", value: "fast" },
	{ label: "Balanced", value: "balanced" },
	{ label: "Deep", value: "deep" },
]

const RUN_MODE_KEY = "clara.web.taskRunMode"

export function Tasks() {
	const queryClient = useQueryClient()
	const [selectedId, setSelectedId] = useState<string | null>(null)
	const [loadedTask, setLoadedTask] = useState<TaskPayload | null>(null)
	const [draftMarkdown, setDraftMarkdown] = useState("")
	const [lintResult, setLintResult] = useState<DefinitionLintResult | null>(null)
	const [notice, setNotice] = useState("")
	const [folderFilesDirty, setFolderFilesDirty] = useState(false)
	const [folderMetaDirty, setFolderMetaDirty] = useState(false)
	const [runMode, setRunMode] = useState<RunMode>(() => readStoredRunMode())
	const [runView, setRunViewState] = useState<TaskRunViewState>(() => initialTaskRunViewState())
	const runViewRef = useRef(runView)
	const streamAbortRef = useRef<AbortController | null>(null)
	const runSeqRef = useRef(0)
	const logViewportRef = useRef<HTMLDivElement>(null)
	const liveViewportRef = useRef<HTMLDivElement>(null)

	const tasksQuery = useQuery({
		queryKey: queryKeys.tasks.all,
		queryFn: () => clara.tasks.list(),
		refetchInterval: runView.status === "running" ? false : 20_000,
	})
	const tasks = tasksQuery.data ?? []
	const activeId = selectedId && tasks.some((task) => task.id === selectedId) ? selectedId : (tasks[0]?.id ?? null)
	const activeListEntry = tasks.find((task) => task.id === activeId) ?? null

	const taskQuery = useQuery({
		queryKey: queryKeys.tasks.detail(activeId),
		queryFn: () => (activeId ? clara.tasks.get(activeId) : Promise.resolve(null)),
		enabled: Boolean(activeId),
	})

	const isFolder = loadedTask?.format === "folder"
	const dirty = Boolean(loadedTask && !isFolder && draftMarkdown !== loadedTask.markdown)
	const effectiveDirty = isFolder ? folderFilesDirty || folderMetaDirty : dirty
	const loadedTaskInvalid = Boolean(loadedTask && "invalid" in loadedTask && loadedTask.invalid)
	const running = runView.status === "running"
	const draftSchedule = useMemo(() => readTaskScheduleFromMarkdown(draftMarkdown), [draftMarkdown])

	const createMutation = useMutation({
		mutationFn: () => clara.tasks.create("New Task"),
		onSuccess: (task) => {
			upsertTaskInCache(queryClient, task)
			queryClient.setQueryData(queryKeys.tasks.detail(task.id), task)
			setSelectedId(task.id)
			setLoadedTask(task)
			setDraftMarkdown(task.markdown)
			setLintResult(null)
			setNotice("")
			resetRunView()
		},
		onError: (error) => setNotice(errorMessage(error)),
	})

	const saveMutation = useMutation({
		mutationFn: async () => {
			if (!loadedTask) throw new Error("No task selected")
			return await clara.tasks.save(loadedTask.id, draftMarkdown)
		},
		onSuccess: (task) => {
			upsertTaskInCache(queryClient, task)
			queryClient.setQueryData(queryKeys.tasks.detail(task.id), task)
			setSelectedId(task.id)
			setLoadedTask(task)
			setDraftMarkdown(task.markdown)
			setLintResult(null)
			setNotice("Saved")
		},
		onError: (error) => setNotice(errorMessage(error)),
	})

	const deleteMutation = useMutation({
		mutationFn: async (task: TaskPayload) => {
			await clara.tasks.delete(task.id)
			return task.id
		},
		onSuccess: async (deletedId) => {
			queryClient.setQueryData<TaskDefinitionEntry[]>(queryKeys.tasks.all, (current = []) =>
				current.filter((task) => task.id !== deletedId),
			)
			queryClient.removeQueries({ queryKey: queryKeys.tasks.detail(deletedId) })
			setSelectedId(null)
			setLoadedTask(null)
			setDraftMarkdown("")
			setLintResult(null)
			setNotice("Deleted")
			resetRunView()
			await queryClient.invalidateQueries({ queryKey: queryKeys.tasks.all })
		},
		onError: (error) => setNotice(errorMessage(error)),
	})

	const validateMutation = useMutation({
		mutationFn: async () => {
			if (!loadedTask) throw new Error("No task selected")
			if (effectiveDirty) throw new Error("Save before checking references.")
			return await clara.tasks.validate(loadedTask.id)
		},
		onSuccess: (result) => {
			setLintResult(result)
			setNotice(result.ok ? "Validation passed" : "Validation failed")
		},
		onError: (error) => setNotice(errorMessage(error)),
	})

	// Load the server task snapshot into the editable form when the selection or data changes.
	// This stays an effect rather than the render-phase "derive during render" remedy because
	// the reset runs resetRunView(), which synchronously writes `runViewRef` (read by the
	// streaming callbacks) — and a ref write is not allowed during render (react-hooks/refs).
	/* eslint-disable react-hooks/set-state-in-effect -- syncs server data into the editable form + streaming mirror ref; render-phase derivation can't write the ref */
	useEffect(() => {
		if (taskQuery.data) {
			setLoadedTask(taskQuery.data)
			setDraftMarkdown(taskQuery.data.markdown)
			setLintResult(null)
			setNotice("")
			setFolderFilesDirty(false)
			setFolderMetaDirty(false)
			resetRunView()
		} else if (!activeId) {
			setLoadedTask(null)
			setDraftMarkdown("")
			setLintResult(null)
			setNotice("")
			setFolderFilesDirty(false)
			setFolderMetaDirty(false)
			resetRunView()
		}
	}, [activeId, taskQuery.data])
	/* eslint-enable react-hooks/set-state-in-effect */

	useEffect(() => {
		localStorage.setItem(RUN_MODE_KEY, runMode)
	}, [runMode])

	useEffect(() => {
		const viewport = logViewportRef.current
		if (viewport) viewport.scrollTo({ top: viewport.scrollHeight })
	}, [runView.log])

	useEffect(() => {
		const viewport = liveViewportRef.current
		if (viewport) viewport.scrollTo({ top: viewport.scrollHeight })
	}, [runView.liveOutput])

	useEffect(() => {
		if (!activeId) return
		const controller = new AbortController()
		const seq = nextRunSeq(controller)
		void reconnectRun(activeId, controller, seq)
		return () => {
			controller.abort()
			if (streamAbortRef.current === controller) streamAbortRef.current = null
		}
	}, [activeId])

	useEffect(() => {
		return () => streamAbortRef.current?.abort()
	}, [])

	if (tasksQuery.isLoading) return <LoadingPane label="Loading tasks" />
	if (tasksQuery.isError) return <ErrorPane error={tasksQuery.error} onRetry={() => void tasksQuery.refetch()} />

	const groups = groupTasks(tasks)

	function setRunView(next: TaskRunViewState) {
		runViewRef.current = next
		setRunViewState(next)
	}

	function resetRunView(status: TaskRunViewState["status"] = "idle") {
		setRunView(initialTaskRunViewState(status))
	}

	function nextRunSeq(controller: AbortController) {
		streamAbortRef.current?.abort()
		streamAbortRef.current = controller
		return ++runSeqRef.current
	}

	function handleRunEvent(event: Parameters<typeof applyTaskRunEvent>[1]) {
		const result = applyTaskRunEvent(runViewRef.current, event)
		setRunView(result.state)
	}

	async function reconnectRun(id: string, controller: AbortController, seq: number) {
		try {
			const body = await clara.tasks.reconnectRun(id, controller.signal)
			if (!body || controller.signal.aborted || seq !== runSeqRef.current) return
			resetRunView("running")
			await readTaskRunStream(body, handleRunEvent)
		} catch (error) {
			if (isAbortError(error) || controller.signal.aborted || seq !== runSeqRef.current) return
			setRunView({ ...runViewRef.current, status: "error", error: errorMessage(error) })
		} finally {
			if (streamAbortRef.current === controller) streamAbortRef.current = null
		}
	}

	async function runTask() {
		if (!loadedTask) return
		if (loadedTaskInvalid) {
			setNotice("Fix the task Markdown before running.")
			return
		}
		if (effectiveDirty) {
			setNotice("Save before running.")
			return
		}

		const controller = new AbortController()
		const seq = nextRunSeq(controller)
		resetRunView("running")
		setNotice("")
		setLintResult(null)

		try {
			const body = await clara.tasks.startRun(loadedTask.id, runMode, { signal: controller.signal })
			if (controller.signal.aborted || seq !== runSeqRef.current) return
			await readTaskRunStream(body, handleRunEvent)
		} catch (error) {
			if (!isAbortError(error)) {
				setRunView({ ...runViewRef.current, status: "error", error: errorMessage(error) })
			}
		} finally {
			if (streamAbortRef.current === controller) streamAbortRef.current = null
			await queryClient.invalidateQueries({ queryKey: queryKeys.runs.all })
		}
	}

	async function stopTask() {
		if (!loadedTask) return
		streamAbortRef.current?.abort()
		try {
			await clara.tasks.stopRun(loadedTask.id)
		} catch (error) {
			setNotice(errorMessage(error))
		}
		setRunView({
			...runViewRef.current,
			status: "cancelled",
			error: "",
			log: [...runViewRef.current.log, "-- cancelled --"],
		})
	}

	function selectTask(id: string) {
		if (id === activeId) return
		if (effectiveDirty && loadedTask && !confirm(`Discard unsaved changes to "${loadedTask.name}"?`)) return
		setSelectedId(id)
	}

	function resetDraft() {
		if (!loadedTask) return
		setDraftMarkdown(loadedTask.markdown)
		setLintResult(null)
		setNotice("")
	}

	function deleteTask() {
		if (!loadedTask) return
		if (!confirm(`Delete task "${loadedTask.name}"?`)) return
		deleteMutation.mutate(loadedTask)
	}

	function updateDraftSchedule(next: Parameters<typeof updateTaskScheduleMarkdown>[1]) {
		try {
			setDraftMarkdown(updateTaskScheduleMarkdown(draftMarkdown, next))
			setLintResult(null)
			setNotice("")
		} catch (error) {
			setNotice(errorMessage(error))
		}
	}

	return (
		<Stack gap="md" className="task-workbench">
			<Group justify="space-between" align="flex-start">
				<div>
					<Title order={1}>Tasks</Title>
					<Text c="dimmed" size="sm">
						{tasks.length} task definitions
					</Text>
				</div>
				<Group gap="xs">
					<Button
						leftSection={<SquarePen size={15} />}
						onClick={() => createMutation.mutate()}
						loading={createMutation.isPending}
						variant="light"
					>
						New
					</Button>
					<Tooltip label="Refresh tasks">
						<ActionIcon
							aria-label="Refresh tasks"
							onClick={() => void tasksQuery.refetch()}
							variant="light"
						>
							<RefreshCw size={16} />
						</ActionIcon>
					</Tooltip>
				</Group>
			</Group>

			<div className="task-layout">
				<Card className="panel task-list-panel">
					<ScrollArea h="100%">
						<Stack gap="md">
							{groups.map(([label, items]) => (
								<Stack gap="xs" key={label}>
									<Group justify="space-between">
										<Text size="xs" fw={800} c="dimmed" tt="uppercase">
											{label}
										</Text>
										<Badge variant="light">{items.length}</Badge>
									</Group>
									{items.map((task) => (
										<TaskButton
											key={task.id}
											task={task}
											active={task.id === activeId}
											disabled={running}
											onClick={() => selectTask(task.id)}
										/>
									))}
								</Stack>
							))}
							{tasks.length === 0 ? (
								<Text c="dimmed" size="sm">
									No tasks yet.
								</Text>
							) : null}
						</Stack>
					</ScrollArea>
				</Card>

				<Card className="panel task-editor-panel">
					{loadedTask || activeListEntry ? (
						<>
							<Group className="task-toolbar" justify="space-between" align="center">
								<div>
									<Title order={2}>{loadedTask?.name ?? activeListEntry?.name}</Title>
									<Text size="xs" c="dimmed">
										{activeId}
									</Text>
								</div>
								<Group gap="xs">
									<Badge
										color={(loadedTask?.enabled ?? activeListEntry?.enabled) ? "teal" : "gray"}
										variant="light"
									>
										{(loadedTask?.enabled ?? activeListEntry?.enabled) ? "enabled" : "disabled"}
									</Badge>
									{loadedTaskInvalid ? (
										<Badge color="red" variant="light">
											invalid
										</Badge>
									) : null}
									{effectiveDirty ? (
										<Badge color="orange" variant="light">
											unsaved
										</Badge>
									) : null}
								</Group>
							</Group>

							<Group className="task-actions" justify="space-between">
								<Group gap="xs">
									{running ? (
										<Button
											color="red"
											variant="light"
											leftSection={<CircleStop size={15} />}
											onClick={() => void stopTask()}
										>
											Stop
										</Button>
									) : (
										<>
											<SegmentedControl
												data={runModes}
												value={runMode}
												onChange={(value) => setRunMode(value)}
												size="xs"
											/>
											<Button
												leftSection={<Play size={15} />}
												onClick={() => void runTask()}
												disabled={
													!loadedTask ||
													loadedTaskInvalid ||
													effectiveDirty ||
													taskQuery.isLoading
												}
												variant="light"
											>
												Run
											</Button>
										</>
									)}
									<Button
										leftSection={<Check size={15} />}
										onClick={() => validateMutation.mutate()}
										loading={validateMutation.isPending}
										disabled={!loadedTask || effectiveDirty || taskQuery.isLoading}
										variant="light"
									>
										Check
									</Button>
								</Group>
								<Group gap="xs">
									{!isFolder ? (
										<>
											<Button
												leftSection={<RotateCcw size={15} />}
												onClick={resetDraft}
												disabled={!dirty || saveMutation.isPending}
												variant="subtle"
											>
												Reset
											</Button>
											<Button
												leftSection={<Save size={15} />}
												onClick={() => saveMutation.mutate()}
												loading={saveMutation.isPending}
												disabled={!dirty || taskQuery.isLoading}
											>
												Save
											</Button>
										</>
									) : null}
									<Button
										color="red"
										leftSection={<Trash2 size={15} />}
										onClick={deleteTask}
										loading={deleteMutation.isPending}
										disabled={!loadedTask || running || taskQuery.isLoading}
										variant="light"
									>
										Delete
									</Button>
								</Group>
							</Group>

							{notice ? (
								<StatusBanner
									text={notice}
									tone={
										notice.toLowerCase().includes("failed") || notice.toLowerCase().includes("fix")
											? "error"
											: "info"
									}
								/>
							) : null}
							{lintResult ? <LintBanner result={lintResult} /> : null}
							{runView.status === "error" && runView.error ? (
								<StatusBanner text={runView.error} tone="error" />
							) : null}
							{loadedTaskInvalid && loadedTask && "error" in loadedTask ? (
								<StatusBanner text={loadedTask.error} tone="error" />
							) : null}

							{isFolder && loadedTask ? (
								<div className="schedule-panel">
									<FolderMetaForm
										taskId={loadedTask.id}
										disabled={running}
										onDirtyChange={setFolderMetaDirty}
										onNotice={setNotice}
									/>
								</div>
							) : (
								<div className="schedule-panel">
									<Group justify="space-between" mb="xs">
										<Text size="xs" fw={800} c="dimmed" tt="uppercase">
											Schedule
										</Text>
										<Badge
											variant="light"
											color={draftSchedule.error ? "red" : dirty ? "orange" : "gray"}
										>
											{draftSchedule.error ? "invalid" : dirty ? "unsaved" : "saved"}
										</Badge>
									</Group>
									{draftSchedule.error ? (
										<StatusBanner text={draftSchedule.error} tone="error" />
									) : (
										<ScheduleEditor
											schedule={draftSchedule.schedule}
											schedulePolicy={draftSchedule.schedulePolicy}
											onUpdate={updateDraftSchedule}
										/>
									)}
								</div>
							)}

							<div className="task-editor-body">
								{isFolder && loadedTask ? (
									<FolderFilesPane
										taskId={loadedTask.id}
										disabled={running}
										onDirtyChange={setFolderFilesDirty}
										onNotice={setNotice}
									/>
								) : (
									<div className="task-markdown-pane">
										<Group justify="space-between" align="flex-start" mb={4}>
											<Text size="xs" fw={800} c="dimmed" tt="uppercase">
												Task Markdown
											</Text>
											<Text size="xs" c="dimmed" ta="right" className="task-markdown-help">
												<Code>TASK_CWD</Code> / <Code>Task_CWD()</Code> current cwd ·{" "}
												<Code>Task_CWD("task-id")</Code> another cwd · default{" "}
												<Code>{"@/tasks/artifacts/{{task-id}}"}</Code>
											</Text>
										</Group>
										{taskQuery.isLoading ? <LoadingPane label="Loading definition" /> : null}
										<div className="task-editor-textarea">
											<CodeEditor
												value={draftMarkdown}
												onChange={(value) => {
													setDraftMarkdown(value)
													setLintResult(null)
													setNotice("")
												}}
												documentId={loadedTask?.id ?? activeId ?? ""}
												filename={`${loadedTask?.id ?? activeId ?? "task"}.md`}
												language="markdown"
												disabled={taskQuery.isLoading}
												ariaLabel="Task Markdown"
												fillHeight
											/>
										</div>
									</div>
								)}
								<div className="task-run-pane">
									<Group justify="space-between" mb="xs">
										<Text size="xs" fw={800} c="dimmed" tt="uppercase">
											Run
										</Text>
										<Badge variant="light" color={runStatusColor(runView.status)}>
											{runView.status}
										</Badge>
									</Group>
									<ScrollArea className="task-run-log" viewportRef={logViewportRef}>
										<Stack gap={4}>
											{runView.log.map((line, index) => (
												<Code key={`${line}-${index}`} className="task-run-line">
													{line}
												</Code>
											))}
											{runView.log.length === 0 ? (
												<Text c="dimmed" size="sm">
													No run output.
												</Text>
											) : null}
										</Stack>
									</ScrollArea>
									<ScrollArea className="task-live-output" viewportRef={liveViewportRef}>
										<Code block>{runView.liveOutput || " "}</Code>
									</ScrollArea>
								</div>
							</div>
						</>
					) : (
						<div className="empty-state">
							<Text fw={800}>No task selected</Text>
							<Text c="dimmed" size="sm">
								Create or select a task to edit its Markdown.
							</Text>
						</div>
					)}
				</Card>
			</div>
		</Stack>
	)
}

function groupTasks(tasks: TaskDefinitionEntry[]): [string, TaskDefinitionEntry[]][] {
	const enabled = tasks.filter((task) => task.enabled)
	const disabled = tasks.filter((task) => !task.enabled)
	const invalid = tasks.filter((task) => "invalid" in task && task.invalid)
	return [
		["Invalid", invalid] as [string, TaskDefinitionEntry[]],
		["Enabled", enabled.filter((task) => !("invalid" in task && task.invalid))] as [string, TaskDefinitionEntry[]],
		["Disabled", disabled.filter((task) => !("invalid" in task && task.invalid))] as [
			string,
			TaskDefinitionEntry[],
		],
	].filter(([, items]) => items.length > 0)
}

function TaskButton({
	task,
	active,
	disabled,
	onClick,
}: {
	task: TaskDefinitionEntry
	active: boolean
	disabled: boolean
	onClick: () => void
}) {
	const invalid = "invalid" in task && task.invalid
	const tags = task.tags ?? []
	return (
		<button className={active ? "list-row active" : "list-row"} onClick={onClick} type="button" disabled={disabled}>
			<Group justify="space-between" wrap="nowrap" align="flex-start">
				<div>
					<Text size="sm" fw={700} lineClamp={1}>
						{task.name}
					</Text>
					<Text size="xs" c="dimmed" lineClamp={1}>
						{task.id}
					</Text>
					<Group gap={4} mt={6}>
						{tags.map((tag) => (
							<Badge key={tag} size="xs" variant="outline">
								{tag}
							</Badge>
						))}
					</Group>
				</div>
				<Badge color={invalid ? "red" : task.enabled ? "teal" : "gray"} variant="light">
					{invalid ? "invalid" : task.enabled ? "on" : "off"}
				</Badge>
			</Group>
		</button>
	)
}

function StatusBanner({ text, tone }: { text: string; tone: "info" | "error" }) {
	return (
		<div className={tone === "error" ? "status-banner error" : "status-banner"}>
			<Text size="sm" className="pre-wrap">
				{text}
			</Text>
		</div>
	)
}

function LintBanner({ result }: { result: DefinitionLintResult }) {
	const lines = result.ok ? (result.warnings.length ? result.warnings : ["ok"]) : result.errors
	return (
		<div className={result.ok ? "status-banner" : "status-banner error"}>
			<Text size="sm" className="pre-wrap">
				{lines.join("\n")}
			</Text>
		</div>
	)
}

function readStoredRunMode(): RunMode {
	if (typeof localStorage === "undefined") return "balanced"
	const value = localStorage.getItem(RUN_MODE_KEY)
	return value === "fast" || value === "deep" ? value : "balanced"
}

function upsertTaskInCache(queryClient: ReturnType<typeof useQueryClient>, task: TaskPayload) {
	queryClient.setQueryData<TaskDefinitionEntry[]>(queryKeys.tasks.all, (current = []) => {
		const entry = taskListEntry(task)
		const exists = current.some((item) => item.id === entry.id)
		const next = exists ? current.map((item) => (item.id === entry.id ? entry : item)) : [...current, entry]
		return [...next].sort((a, b) => a.name.localeCompare(b.name))
	})
}

function taskListEntry(task: TaskPayload): TaskDefinitionEntry {
	// The list view doesn't need the (potentially large) markdown body. The cast is sound:
	// TaskPayload is `TaskDefinitionEntry & { markdown }`, so dropping markdown yields the union
	// back — but `omit`'s `Omit<T, K>` return type can't express that for a discriminated union.
	return omit(task, "markdown") as TaskDefinitionEntry
}

function runStatusColor(status: TaskRunViewState["status"]) {
	if (status === "running") return "orange"
	if (status === "done") return "teal"
	if (status === "error") return "red"
	return "gray"
}

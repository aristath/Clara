import {
	ActionIcon,
	Badge,
	Button,
	Card,
	Code,
	Group,
	ScrollArea,
	Select,
	Stack,
	Text,
	Textarea,
	Title,
	Tooltip,
} from "@mantine/core"
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query"
import { Check, CircleStop, Play, RefreshCw, RotateCcw, Save, SquarePen, Trash2 } from "lucide-react"
import { useEffect, useRef, useState } from "react"
import {
	applyPlaybookRunEvent,
	errorMessage,
	initialPlaybookRunViewState,
	isAbortError,
	omit,
	readPlaybookRunStream,
	type DefinitionLintResult,
	reasoningOptions,
	resolveReasoningEffort,
	parsePlaybookInputs,
	type PlaybookDefinitionEntry,
	type PlaybookPayload,
	type PlaybookRunViewState,
} from "@clara/shared"
import { clara } from "../client"
import { CodeEditor } from "../components/CodeEditor"
import { ErrorPane, LoadingPane } from "../components/DataState"
import { FolderFilesPane, FolderMetaForm } from "../components/FolderPlaybookEditor"
import { queryKeys } from "../query-keys"

const REASONING_KEY = "clara.web.playbookReasoningEffort"

export function Playbooks() {
	const queryClient = useQueryClient()
	const [selectedId, setSelectedId] = useState<string | null>(null)
	const [loadedPlaybook, setLoadedPlaybook] = useState<PlaybookPayload | null>(null)
	const [draftMarkdown, setDraftMarkdown] = useState("")
	const [lintResult, setLintResult] = useState<DefinitionLintResult | null>(null)
	const [notice, setNotice] = useState("")
	const [runInputs, setRunInputs] = useState("")
	const [folderFilesDirty, setFolderFilesDirty] = useState(false)
	const [folderMetaDirty, setFolderMetaDirty] = useState(false)
	const [selectedReasoningEffort, setSelectedReasoningEffort] = useState<string | null>(() =>
		readStoredReasoningEffort(),
	)
	const [runView, setRunViewState] = useState<PlaybookRunViewState>(() => initialPlaybookRunViewState())
	const runViewRef = useRef(runView)
	const streamAbortRef = useRef<AbortController | null>(null)
	const runSeqRef = useRef(0)
	const logViewportRef = useRef<HTMLDivElement>(null)
	const liveViewportRef = useRef<HTMLDivElement>(null)

	const settingsQuery = useQuery({ queryKey: queryKeys.settings, queryFn: () => clara.settings.get() })
	const reasoning = reasoningOptions(settingsQuery.data ?? {})
	const reasoningEffort = resolveReasoningEffort(settingsQuery.data ?? {}, selectedReasoningEffort)

	const playbooksQuery = useQuery({
		queryKey: queryKeys.playbooks.all,
		queryFn: () => clara.playbooks.list(),
		refetchInterval: runView.status === "running" ? false : 20_000,
	})
	const playbooks = playbooksQuery.data ?? []
	const activeId =
		selectedId && playbooks.some((playbook) => playbook.id === selectedId) ? selectedId : (playbooks[0]?.id ?? null)
	const activeListEntry = playbooks.find((playbook) => playbook.id === activeId) ?? null

	const playbookQuery = useQuery({
		queryKey: queryKeys.playbooks.detail(activeId),
		queryFn: () => (activeId ? clara.playbooks.get(activeId) : Promise.resolve(null)),
		enabled: Boolean(activeId),
	})

	const isFolder = loadedPlaybook?.format === "folder"
	const dirty = Boolean(loadedPlaybook && !isFolder && draftMarkdown !== loadedPlaybook.markdown)
	const effectiveDirty = isFolder ? folderFilesDirty || folderMetaDirty : dirty
	const loadedPlaybookInvalid = Boolean(loadedPlaybook && "invalid" in loadedPlaybook && loadedPlaybook.invalid)
	const running = runView.status === "running"

	const createMutation = useMutation({
		mutationFn: () => clara.playbooks.create("New Playbook"),
		onSuccess: (playbook) => {
			upsertPlaybookInCache(queryClient, playbook)
			queryClient.setQueryData(queryKeys.playbooks.detail(playbook.id), playbook)
			setSelectedId(playbook.id)
			setLoadedPlaybook(playbook)
			setDraftMarkdown(playbook.markdown)
			setLintResult(null)
			setNotice("")
			resetRunView()
		},
		onError: (error) => setNotice(errorMessage(error)),
	})

	const saveMutation = useMutation({
		mutationFn: async () => {
			if (!loadedPlaybook) throw new Error("No playbook selected")
			return await clara.playbooks.save(loadedPlaybook.id, draftMarkdown)
		},
		onSuccess: (playbook) => {
			upsertPlaybookInCache(queryClient, playbook)
			queryClient.setQueryData(queryKeys.playbooks.detail(playbook.id), playbook)
			setSelectedId(playbook.id)
			setLoadedPlaybook(playbook)
			setDraftMarkdown(playbook.markdown)
			setLintResult(null)
			setNotice("Saved")
		},
		onError: (error) => setNotice(errorMessage(error)),
	})

	const deleteMutation = useMutation({
		mutationFn: async (playbook: PlaybookPayload) => {
			await clara.playbooks.delete(playbook.id)
			return playbook.id
		},
		onSuccess: async (deletedId) => {
			queryClient.setQueryData<PlaybookDefinitionEntry[]>(queryKeys.playbooks.all, (current = []) =>
				current.filter((playbook) => playbook.id !== deletedId),
			)
			queryClient.removeQueries({ queryKey: queryKeys.playbooks.detail(deletedId) })
			setSelectedId(null)
			setLoadedPlaybook(null)
			setDraftMarkdown("")
			setLintResult(null)
			setNotice("Deleted")
			resetRunView()
			await queryClient.invalidateQueries({ queryKey: queryKeys.playbooks.all })
		},
		onError: (error) => setNotice(errorMessage(error)),
	})

	const validateMutation = useMutation({
		mutationFn: async () => {
			if (!loadedPlaybook) throw new Error("No playbook selected")
			if (effectiveDirty) throw new Error("Save before checking references.")
			return await clara.playbooks.validate(loadedPlaybook.id)
		},
		onSuccess: (result) => {
			setLintResult(result)
			setNotice(result.ok ? "Validation passed" : "Validation failed")
		},
		onError: (error) => setNotice(errorMessage(error)),
	})

	// Load the server playbook snapshot into the editable form when the selection or data changes.
	// This stays an effect rather than the render-phase "derive during render" remedy because
	// the reset runs resetRunView(), which synchronously writes `runViewRef` (read by the
	// streaming callbacks) — and a ref write is not allowed during render (react-hooks/refs).
	/* eslint-disable react-hooks/set-state-in-effect -- syncs server data into the editable form + streaming mirror ref; render-phase derivation can't write the ref */
	useEffect(() => {
		if (playbookQuery.data) {
			setLoadedPlaybook(playbookQuery.data)
			setDraftMarkdown(playbookQuery.data.markdown)
			setLintResult(null)
			setNotice("")
			setFolderFilesDirty(false)
			setFolderMetaDirty(false)
			resetRunView()
		} else if (!activeId) {
			setLoadedPlaybook(null)
			setDraftMarkdown("")
			setLintResult(null)
			setNotice("")
			setFolderFilesDirty(false)
			setFolderMetaDirty(false)
			resetRunView()
		}
	}, [activeId, playbookQuery.data])
	/* eslint-enable react-hooks/set-state-in-effect */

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

	if (playbooksQuery.isLoading) return <LoadingPane label="Loading playbooks" />
	if (playbooksQuery.isError)
		return <ErrorPane error={playbooksQuery.error} onRetry={() => void playbooksQuery.refetch()} />

	const groups = groupPlaybooks(playbooks)

	function setRunView(next: PlaybookRunViewState) {
		runViewRef.current = next
		setRunViewState(next)
	}

	function resetRunView(status: PlaybookRunViewState["status"] = "idle") {
		setRunView(initialPlaybookRunViewState(status))
	}

	function nextRunSeq(controller: AbortController) {
		streamAbortRef.current?.abort()
		streamAbortRef.current = controller
		return ++runSeqRef.current
	}

	function handleRunEvent(event: Parameters<typeof applyPlaybookRunEvent>[1]) {
		const result = applyPlaybookRunEvent(runViewRef.current, event)
		setRunView(result.state)
	}

	async function reconnectRun(id: string, controller: AbortController, seq: number) {
		try {
			const body = await clara.playbooks.reconnectRun(id, controller.signal)
			if (!body || controller.signal.aborted || seq !== runSeqRef.current) return
			resetRunView("running")
			await readPlaybookRunStream(body, handleRunEvent)
		} catch (error) {
			if (isAbortError(error) || controller.signal.aborted || seq !== runSeqRef.current) return
			setRunView({ ...runViewRef.current, status: "error", error: errorMessage(error) })
		} finally {
			if (streamAbortRef.current === controller) streamAbortRef.current = null
		}
	}

	async function runPlaybook() {
		if (!loadedPlaybook) return
		if (loadedPlaybookInvalid) {
			setNotice("Fix the playbook Markdown before running.")
			return
		}
		if (effectiveDirty) {
			setNotice("Save before running.")
			return
		}
		let inputs
		try {
			inputs = parsePlaybookInputs(runInputs)
		} catch (error) {
			setNotice(errorMessage(error))
			return
		}

		const controller = new AbortController()
		const seq = nextRunSeq(controller)
		resetRunView("running")
		setNotice("")
		setLintResult(null)

		try {
			const body = await clara.playbooks.startRun(loadedPlaybook.id, {
				...(inputs ? { inputs } : {}),
				reasoning_effort: reasoningEffort,
				signal: controller.signal,
			})
			if (controller.signal.aborted || seq !== runSeqRef.current) return
			await readPlaybookRunStream(body, handleRunEvent)
		} catch (error) {
			if (!isAbortError(error)) {
				setRunView({ ...runViewRef.current, status: "error", error: errorMessage(error) })
			}
		} finally {
			if (streamAbortRef.current === controller) streamAbortRef.current = null
			await queryClient.invalidateQueries({ queryKey: queryKeys.runs.all })
		}
	}

	async function stopPlaybook() {
		if (!loadedPlaybook) return
		streamAbortRef.current?.abort()
		try {
			await clara.playbooks.stopRun(loadedPlaybook.id)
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

	function selectPlaybook(id: string) {
		if (id === activeId) return
		if (effectiveDirty && loadedPlaybook && !confirm(`Discard unsaved changes to "${loadedPlaybook.name}"?`)) return
		setSelectedId(id)
	}

	function resetDraft() {
		if (!loadedPlaybook) return
		setDraftMarkdown(loadedPlaybook.markdown)
		setLintResult(null)
		setNotice("")
	}

	function deletePlaybook() {
		if (!loadedPlaybook) return
		if (!confirm(`Delete playbook "${loadedPlaybook.name}"?`)) return
		deleteMutation.mutate(loadedPlaybook)
	}

	return (
		<Stack gap="md" className="playbook-workbench">
			<Group justify="space-between" align="flex-start">
				<div>
					<Text c="dimmed" size="sm">
						{playbooks.length} playbook definitions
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
					<Tooltip label="Refresh playbooks">
						<ActionIcon
							aria-label="Refresh playbooks"
							onClick={() => void playbooksQuery.refetch()}
							variant="light"
						>
							<RefreshCw size={16} />
						</ActionIcon>
					</Tooltip>
				</Group>
			</Group>

			<div className="playbook-layout">
				<Card className="panel playbook-list-panel">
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
									{items.map((playbook) => (
										<PlaybookButton
											key={playbook.id}
											playbook={playbook}
											active={playbook.id === activeId}
											disabled={running}
											onClick={() => selectPlaybook(playbook.id)}
										/>
									))}
								</Stack>
							))}
							{playbooks.length === 0 ? (
								<Text c="dimmed" size="sm">
									No playbooks yet.
								</Text>
							) : null}
						</Stack>
					</ScrollArea>
				</Card>

				<Card className="panel playbook-editor-panel">
					{loadedPlaybook || activeListEntry ? (
						<>
							<Group className="playbook-toolbar" justify="space-between" align="center">
								<div>
									<Title order={2}>{loadedPlaybook?.name ?? activeListEntry?.name}</Title>
									<Text size="xs" c="dimmed">
										{activeId}
									</Text>
								</div>
								<Group gap="xs">
									{loadedPlaybookInvalid ? (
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

							<Group className="playbook-actions" justify="space-between">
								<Group gap="xs">
									{running ? (
										<Button
											color="red"
											variant="light"
											leftSection={<CircleStop size={15} />}
											onClick={() => void stopPlaybook()}
										>
											Stop
										</Button>
									) : (
										<>
											{reasoning.levels.length > 0 && (
												<Select
													aria-label="Reasoning level"
													title="Reasoning level for playbook prompts"
													data={reasoning.levels}
													value={reasoningEffort ?? null}
													onChange={(value) => {
														setSelectedReasoningEffort(value)
														if (value) localStorage.setItem(REASONING_KEY, value)
													}}
													size="xs"
													allowDeselect={false}
												/>
											)}
											<Button
												leftSection={<Play size={15} />}
												onClick={() => void runPlaybook()}
												disabled={
													!loadedPlaybook ||
													loadedPlaybookInvalid ||
													effectiveDirty ||
													playbookQuery.isLoading ||
													settingsQuery.isLoading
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
										disabled={!loadedPlaybook || effectiveDirty || playbookQuery.isLoading}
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
												disabled={!dirty || playbookQuery.isLoading}
											>
												Save
											</Button>
										</>
									) : null}
									<Button
										color="red"
										leftSection={<Trash2 size={15} />}
										onClick={deletePlaybook}
										loading={deleteMutation.isPending}
										disabled={!loadedPlaybook || running || playbookQuery.isLoading}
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
							{loadedPlaybookInvalid && loadedPlaybook && "error" in loadedPlaybook ? (
								<StatusBanner text={loadedPlaybook.error} tone="error" />
							) : null}

							{isFolder && loadedPlaybook ? (
								<div className="playbook-metadata-panel">
									<FolderMetaForm
										playbookId={loadedPlaybook.id}
										disabled={running}
										onDirtyChange={setFolderMetaDirty}
										onNotice={setNotice}
									/>
								</div>
							) : null}

							<div className="playbook-editor-body">
								{isFolder && loadedPlaybook ? (
									<FolderFilesPane
										playbookId={loadedPlaybook.id}
										disabled={running}
										onDirtyChange={setFolderFilesDirty}
										onNotice={setNotice}
									/>
								) : (
									<div className="playbook-markdown-pane">
										<Group justify="space-between" align="flex-start" mb={4}>
											<Text size="xs" fw={800} c="dimmed" tt="uppercase">
												Playbook Markdown
											</Text>
											<Text size="xs" c="dimmed" ta="right" className="playbook-markdown-help">
												<Code>PLAYBOOK_CWD</Code> / <Code>Playbook_CWD()</Code> current cwd ·{" "}
												<Code>Playbook_CWD("playbook-id")</Code> another cwd · default{" "}
												<Code>{"@/playbooks/artifacts/{{playbook-id}}"}</Code>
											</Text>
										</Group>
										{playbookQuery.isLoading ? <LoadingPane label="Loading definition" /> : null}
										<div className="playbook-editor-textarea">
											<CodeEditor
												value={draftMarkdown}
												onChange={(value) => {
													setDraftMarkdown(value)
													setLintResult(null)
													setNotice("")
												}}
												documentId={loadedPlaybook?.id ?? activeId ?? ""}
												filename={`${loadedPlaybook?.id ?? activeId ?? "playbook"}.md`}
												language="markdown"
												disabled={playbookQuery.isLoading}
												ariaLabel="Playbook Markdown"
												fillHeight
											/>
										</div>
									</div>
								)}
								<div className="playbook-run-pane">
									<Textarea
										label="Run inputs"
										aria-label="Run inputs"
										description="Optional JSON object with strings, numbers, booleans or arrays of strings."
										placeholder={
											'{"prompt":"Coffee at the table","entities":["Daphne","Aristeidis"]}'
										}
										value={runInputs}
										onChange={(event) => setRunInputs(event.currentTarget.value)}
										disabled={running}
										minRows={3}
										mb="sm"
									/>
									<Group justify="space-between" mb="xs">
										<Text size="xs" fw={800} c="dimmed" tt="uppercase">
											Run
										</Text>
										<Badge variant="light" color={runStatusColor(runView.status)}>
											{runView.status}
										</Badge>
									</Group>
									<ScrollArea className="playbook-run-log" viewportRef={logViewportRef}>
										<Stack gap={4}>
											{runView.log.map((line, index) => (
												<Code key={`${line}-${index}`} className="playbook-run-line">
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
									<ScrollArea className="playbook-live-output" viewportRef={liveViewportRef}>
										<Code block>{runView.liveOutput || " "}</Code>
									</ScrollArea>
								</div>
							</div>
						</>
					) : (
						<div className="empty-state">
							<Text fw={800}>No playbook selected</Text>
							<Text c="dimmed" size="sm">
								Create or select a playbook to edit its Markdown.
							</Text>
						</div>
					)}
				</Card>
			</div>
		</Stack>
	)
}

function groupPlaybooks(playbooks: PlaybookDefinitionEntry[]): [string, PlaybookDefinitionEntry[]][] {
	const invalid = playbooks.filter((playbook) => "invalid" in playbook && playbook.invalid)
	const valid = playbooks.filter((playbook) => !("invalid" in playbook && playbook.invalid))
	return [
		["Invalid", invalid],
		["Playbooks", valid],
	].filter(([, items]) => items.length > 0) as [string, PlaybookDefinitionEntry[]][]
}

function PlaybookButton({
	playbook,
	active,
	disabled,
	onClick,
}: {
	playbook: PlaybookDefinitionEntry
	active: boolean
	disabled: boolean
	onClick: () => void
}) {
	const invalid = "invalid" in playbook && playbook.invalid
	const tags = playbook.tags ?? []
	return (
		<button className={active ? "list-row active" : "list-row"} onClick={onClick} type="button" disabled={disabled}>
			<Group justify="space-between" wrap="nowrap" align="flex-start">
				<div>
					<Text size="sm" fw={700} lineClamp={1}>
						{playbook.name}
					</Text>
					<Text size="xs" c="dimmed" lineClamp={1}>
						{playbook.id}
					</Text>
					<Group gap={4} mt={6}>
						{tags.map((tag) => (
							<Badge key={tag} size="xs" variant="outline">
								{tag}
							</Badge>
						))}
					</Group>
				</div>
				{invalid ? (
					<Badge color="red" variant="light">
						invalid
					</Badge>
				) : null}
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

function readStoredReasoningEffort(): string | null {
	return typeof localStorage === "undefined" ? null : localStorage.getItem(REASONING_KEY)
}

function upsertPlaybookInCache(queryClient: ReturnType<typeof useQueryClient>, playbook: PlaybookPayload) {
	queryClient.setQueryData<PlaybookDefinitionEntry[]>(queryKeys.playbooks.all, (current = []) => {
		const entry = playbookListEntry(playbook)
		const exists = current.some((item) => item.id === entry.id)
		const next = exists ? current.map((item) => (item.id === entry.id ? entry : item)) : [...current, entry]
		return [...next].sort((a, b) => a.name.localeCompare(b.name))
	})
}

function playbookListEntry(playbook: PlaybookPayload): PlaybookDefinitionEntry {
	// The list view doesn't need the (potentially large) markdown body. The cast is sound:
	// PlaybookPayload is `PlaybookDefinitionEntry & { markdown }`, so dropping markdown yields the union
	// back — but `omit`'s `Omit<T, K>` return type can't express that for a discriminated union.
	return omit(playbook, "markdown") as PlaybookDefinitionEntry
}

function runStatusColor(status: PlaybookRunViewState["status"]) {
	if (status === "running") return "orange"
	if (status === "done") return "teal"
	if (status === "error") return "red"
	return "gray"
}

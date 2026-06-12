import {
	ActionIcon,
	Badge,
	Button,
	Group,
	NumberInput,
	Stack,
	Switch,
	TagsInput,
	Text,
	Textarea,
	TextInput,
	Tooltip,
} from "@mantine/core"
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query"
import { FilePlus, Save, Trash2 } from "lucide-react"
import { useEffect, useMemo, useRef, useState } from "react"
import { errorMessage, firstNonEmpty, type TaskSchedulePolicy } from "@clara/shared"
import { clara } from "../client"
import { queryKeys } from "../query-keys"
import { CodeEditor } from "./CodeEditor"
import { ScheduleEditor } from "./ScheduleEditor"

interface FolderEditorProps {
	taskId: string
	disabled: boolean
	onDirtyChange: (dirty: boolean) => void
	onNotice: (text: string) => void
}

// ----- Files pane: sidebar + per-file editor with per-file save ----------------

export function FolderFilesPane({ taskId, disabled, onDirtyChange, onNotice }: FolderEditorProps) {
	const queryClient = useQueryClient()
	const filesQuery = useQuery({
		queryKey: queryKeys.tasks.files(taskId),
		queryFn: () => clara.tasks.listFiles(taskId),
	})
	const files = useMemo(() => filesQuery.data ?? [], [filesQuery.data])

	const [activeFile, setActiveFile] = useState<string | null>(null)
	const [drafts, setDrafts] = useState<Record<string, string>>({})
	const [baselines, setBaselines] = useState<Record<string, string>>({})

	// Reset per-file editing state when the task changes. Done during render (not an effect)
	// per React's "adjusting state when data changes" guidance — avoids a cascading re-render.
	const [appliedTaskId, setAppliedTaskId] = useState(taskId)
	if (taskId !== appliedTaskId) {
		setAppliedTaskId(taskId)
		setActiveFile(null)
		setDrafts({})
		setBaselines({})
	}

	// Default the active file to task.js (or the first file) once the listing is known.
	if (files.length > 0 && (!activeFile || !files.some((f) => f.name === activeFile))) {
		setActiveFile(files.find((f) => f.name === "task.js")?.name ?? files[0].name)
	}

	const fileQuery = useQuery({
		queryKey: queryKeys.tasks.file(taskId, activeFile),
		queryFn: () => clara.tasks.getFile(taskId, activeFile!),
		enabled: Boolean(activeFile),
	})

	// Seed draft + baseline the first time a file loads; keep any in-progress draft.
	const [appliedFileData, setAppliedFileData] = useState(fileQuery.data)
	if (fileQuery.data && fileQuery.data !== appliedFileData) {
		setAppliedFileData(fileQuery.data)
		const data = fileQuery.data
		setBaselines((prev) => (prev[data.name] === data.content ? prev : { ...prev, [data.name]: data.content }))
		setDrafts((prev) => (data.name in prev ? prev : { ...prev, [data.name]: data.content }))
	}

	const activeInfo = files.find((f) => f.name === activeFile) ?? null
	const activeDraft = activeFile !== null ? (drafts[activeFile] ?? fileQuery.data?.content ?? "") : ""
	const activeDirty = activeFile !== null && activeFile in baselines && drafts[activeFile] !== baselines[activeFile]
	const anyDirty = files.some((f) => f.name in baselines && drafts[f.name] !== baselines[f.name])

	useEffect(() => {
		onDirtyChange(anyDirty)
	}, [anyDirty, onDirtyChange])

	const saveMutation = useMutation({
		mutationFn: async () => {
			if (!activeFile) throw new Error("No file selected")
			return await clara.tasks.saveFile(taskId, activeFile, drafts[activeFile] ?? "")
		},
		onSuccess: () => {
			if (!activeFile) return
			setBaselines((prev) => ({ ...prev, [activeFile]: drafts[activeFile] ?? "" }))
			onNotice("Saved")
			void queryClient.invalidateQueries({ queryKey: queryKeys.tasks.files(taskId) })
		},
		onError: (error) => onNotice(errorMessage(error)),
	})

	const createMutation = useMutation({
		mutationFn: (name: string) => clara.tasks.createFile(taskId, name, ""),
		onSuccess: (info) => {
			setDrafts((prev) => ({ ...prev, [info.name]: "" }))
			setBaselines((prev) => ({ ...prev, [info.name]: "" }))
			setActiveFile(info.name)
			onNotice("Created")
			void queryClient.invalidateQueries({ queryKey: queryKeys.tasks.files(taskId) })
		},
		onError: (error) => onNotice(errorMessage(error)),
	})

	const deleteMutation = useMutation({
		mutationFn: (name: string) => clara.tasks.deleteFile(taskId, name),
		onSuccess: (_res, name) => {
			setDrafts((prev) => {
				const next = { ...prev }
				delete next[name]
				return next
			})
			setBaselines((prev) => {
				const next = { ...prev }
				delete next[name]
				return next
			})
			if (activeFile === name) setActiveFile(null)
			onNotice("Deleted")
			void queryClient.invalidateQueries({ queryKey: queryKeys.tasks.files(taskId) })
		},
		onError: (error) => onNotice(errorMessage(error)),
	})

	function createFile() {
		const name = window.prompt("New file name (e.g. step.sh, prompt.md)")?.trim()
		if (!name) return
		createMutation.mutate(name)
	}

	function deleteFile(name: string) {
		if (!window.confirm(`Delete "${name}"? This cannot be undone.`)) return
		deleteMutation.mutate(name)
	}

	return (
		<div className="folder-files-pane">
			<div className="folder-file-list">
				<Group justify="space-between" mb={4}>
					<Text size="xs" fw={800} c="dimmed" tt="uppercase">
						Files
					</Text>
					<Tooltip label="New file">
						<ActionIcon
							aria-label="New file"
							variant="light"
							size="sm"
							onClick={createFile}
							disabled={disabled || createMutation.isPending}
						>
							<FilePlus size={14} />
						</ActionIcon>
					</Tooltip>
				</Group>
				<Stack gap={4}>
					{files.map((file) => {
						const fileDirty = file.name in baselines && drafts[file.name] !== baselines[file.name]
						return (
							<div
								key={file.name}
								className={file.name === activeFile ? "folder-file-row active" : "folder-file-row"}
							>
								<button
									type="button"
									className="folder-file-name"
									onClick={() => setActiveFile(file.name)}
									disabled={disabled}
								>
									<Text size="sm" lineClamp={1}>
										{file.name}
									</Text>
									{fileDirty ? <span className="folder-file-dot" aria-label="unsaved" /> : null}
								</button>
								{file.protected ? null : (
									<ActionIcon
										aria-label={`Delete ${file.name}`}
										variant="subtle"
										color="red"
										size="sm"
										onClick={() => deleteFile(file.name)}
										disabled={disabled || deleteMutation.isPending}
									>
										<Trash2 size={13} />
									</ActionIcon>
								)}
							</div>
						)
					})}
					{filesQuery.isError ? (
						<Text c="red" size="sm">
							{errorMessage(filesQuery.error)}
						</Text>
					) : null}
					{!filesQuery.isError && files.length === 0 && !filesQuery.isLoading ? (
						<Text c="dimmed" size="sm">
							No files.
						</Text>
					) : null}
				</Stack>
			</div>

			<div className="folder-file-editor">
				<Group justify="space-between" align="center" mb={4}>
					<Group gap="xs">
						<Text size="xs" fw={800} c="dimmed" tt="uppercase">
							{activeFile ?? "—"}
						</Text>
						{activeInfo?.protected ? (
							<Badge size="xs" variant="light">
								protected
							</Badge>
						) : null}
						{activeDirty ? (
							<Badge size="xs" color="orange" variant="light">
								unsaved
							</Badge>
						) : null}
					</Group>
					<Button
						size="xs"
						leftSection={<Save size={14} />}
						onClick={() => saveMutation.mutate()}
						loading={saveMutation.isPending}
						disabled={disabled || !activeDirty}
					>
						Save
					</Button>
				</Group>
				{fileQuery.isError ? (
					<Text c="red" size="sm" mb={4}>
						{errorMessage(fileQuery.error)}
					</Text>
				) : null}
				<div className="task-editor-textarea">
					<CodeEditor
						value={activeDraft}
						onChange={(value) => {
							if (!activeFile) return
							setDrafts((prev) => ({ ...prev, [activeFile]: value }))
						}}
						documentId={`${taskId}/${activeFile ?? ""}`}
						filename={activeFile ?? "file.txt"}
						language={activeInfo?.language ?? "plaintext"}
						disabled={disabled || fileQuery.isLoading || !activeFile}
						ariaLabel="Task file"
						fillHeight
					/>
				</div>
			</div>
		</div>
	)
}

// ----- Metadata form (task.json) ----------------------------------------------

interface MetaDraft {
	name: string
	enabled: boolean
	description: string
	tags: string[]
	cwd: string
	timeout: number | ""
	schedule: string | null
	schedulePolicy?: TaskSchedulePolicy
}

function parseMeta(content: string): MetaDraft {
	let raw: Record<string, unknown> = {}
	try {
		const parsed: unknown = JSON.parse(content)
		if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) raw = parsed as Record<string, unknown>
	} catch {
		// Leave defaults; the raw task.json file can be fixed in the Files tab.
	}
	return {
		name: typeof raw.name === "string" ? raw.name : "",
		enabled: raw.enabled === true,
		description: typeof raw.description === "string" ? raw.description : "",
		tags: Array.isArray(raw.tags) ? raw.tags.filter((t): t is string => typeof t === "string") : [],
		cwd: typeof raw.cwd === "string" ? raw.cwd : "",
		timeout: typeof raw.timeout === "number" ? raw.timeout : "",
		schedule: typeof raw.schedule === "string" && raw.schedule.trim() ? raw.schedule : null,
		schedulePolicy: raw.schedulePolicy && typeof raw.schedulePolicy === "object" ? raw.schedulePolicy : undefined,
	}
}

export function FolderMetaForm({ taskId, disabled, onDirtyChange, onNotice }: FolderEditorProps) {
	const queryClient = useQueryClient()
	const metaQuery = useQuery({
		queryKey: queryKeys.tasks.file(taskId, "task.json"),
		queryFn: () => clara.tasks.getFile(taskId, "task.json"),
	})

	const [draft, setDraft] = useState<MetaDraft | null>(null)
	const [baseline, setBaseline] = useState<string>("")
	// Mirror the latest draft into a ref so the async save callback can read the current
	// value. Written in an effect (not during render) to satisfy the rules-of-refs.
	const draftRef = useRef(draft)
	useEffect(() => {
		draftRef.current = draft
	}, [draft])

	// Reset when the task changes so a stale draft can't leak across tasks (render-phase
	// reset per React's "adjusting state when data changes" guidance).
	const [appliedTaskId, setAppliedTaskId] = useState(taskId)
	if (taskId !== appliedTaskId) {
		setAppliedTaskId(taskId)
		setDraft(null)
		setBaseline("")
	}

	// Seed on first load, or refresh from the server ONLY when there are no local edits — so a
	// background refetch (e.g. window refocus) can't wipe your typing. Done during render
	// (reading the current draft/baseline directly), which is why the mirror refs are no longer
	// needed for the seed.
	const [appliedMetaData, setAppliedMetaData] = useState(metaQuery.data)
	if (metaQuery.data && metaQuery.data !== appliedMetaData) {
		setAppliedMetaData(metaQuery.data)
		if (draft === null || JSON.stringify(draft) === baseline) {
			const parsed = parseMeta(metaQuery.data.content)
			setDraft(parsed)
			setBaseline(JSON.stringify(parsed))
		}
	}

	const dirty = draft !== null && JSON.stringify(draft) !== baseline

	useEffect(() => {
		onDirtyChange(dirty)
	}, [dirty, onDirtyChange])

	const saveMutation = useMutation({
		mutationFn: async () => {
			if (!draft) throw new Error("Nothing to save")
			return await clara.tasks.saveMeta(taskId, {
				name: draft.name.trim() || "Untitled task",
				enabled: draft.enabled,
				description: draft.description.trim() || null,
				tags: draft.tags.length > 0 ? draft.tags : null,
				cwd: draft.cwd.trim() || null,
				timeout: typeof draft.timeout === "number" && draft.timeout > 0 ? draft.timeout : null,
				schedule: firstNonEmpty(draft.schedule) ?? null,
				schedulePolicy: draft.schedulePolicy ?? null,
			})
		},
		onSuccess: (task) => {
			// Mark clean immediately; the refetch reconciles to normalized values.
			if (draftRef.current) setBaseline(JSON.stringify(draftRef.current))
			onNotice("Saved")
			void queryClient.invalidateQueries({ queryKey: queryKeys.tasks.all })
			void queryClient.invalidateQueries({ queryKey: queryKeys.tasks.file(taskId, "task.json") })
			void queryClient.setQueryData(queryKeys.tasks.detail(taskId), task)
		},
		onError: (error) => onNotice(errorMessage(error)),
	})

	function patch(next: Partial<MetaDraft>) {
		setDraft((prev) => (prev ? { ...prev, ...next } : prev))
	}

	if (metaQuery.isError)
		return (
			<Text c="red" size="sm">
				Could not load task.json: {errorMessage(metaQuery.error)}
			</Text>
		)
	if (!draft)
		return (
			<Text c="dimmed" size="sm">
				Loading metadata…
			</Text>
		)

	return (
		<Stack gap="sm">
			<Group justify="space-between" align="center">
				<Text size="xs" fw={800} c="dimmed" tt="uppercase">
					Metadata
				</Text>
				<Group gap="xs">
					{dirty ? (
						<Badge size="xs" color="orange" variant="light">
							unsaved
						</Badge>
					) : null}
					<Button
						size="xs"
						leftSection={<Save size={14} />}
						onClick={() => saveMutation.mutate()}
						loading={saveMutation.isPending}
						disabled={disabled || !dirty}
					>
						Save
					</Button>
				</Group>
			</Group>

			<Group grow align="flex-start">
				<TextInput
					label="Name"
					value={draft.name}
					onChange={(e) => patch({ name: e.currentTarget.value })}
					disabled={disabled}
				/>
				<Switch
					label="Enabled"
					checked={draft.enabled}
					onChange={(e) => patch({ enabled: e.currentTarget.checked })}
					disabled={disabled}
					mt="lg"
				/>
			</Group>
			<Textarea
				label="Description"
				autosize
				minRows={1}
				maxRows={3}
				value={draft.description}
				onChange={(e) => patch({ description: e.currentTarget.value })}
				disabled={disabled}
			/>
			<Group grow align="flex-start">
				<TagsInput label="Tags" value={draft.tags} onChange={(tags) => patch({ tags })} disabled={disabled} />
				<NumberInput
					label="Timeout (seconds)"
					min={0}
					step={60}
					value={draft.timeout}
					onChange={(value) => patch({ timeout: typeof value === "number" ? value : "" })}
					disabled={disabled}
				/>
			</Group>
			<TextInput
				label="Working directory (cwd)"
				placeholder="@/tasks/artifacts/{{task-id}}"
				value={draft.cwd}
				onChange={(e) => patch({ cwd: e.currentTarget.value })}
				disabled={disabled}
			/>

			<div>
				<Text size="xs" fw={800} c="dimmed" tt="uppercase" mb={6}>
					Schedule
				</Text>
				<ScheduleEditor
					schedule={draft.schedule}
					schedulePolicy={draft.schedulePolicy}
					onUpdate={(next) => patch({ schedule: next.schedule, schedulePolicy: next.schedulePolicy })}
				/>
			</div>
		</Stack>
	)
}

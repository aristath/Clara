import {
	ActionIcon,
	Badge,
	Button,
	Card,
	Group,
	Image,
	ScrollArea,
	Stack,
	Table,
	Text,
	Title,
	Tooltip,
	UnstyledButton,
} from "@mantine/core"
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query"
import {
	ArrowDown,
	ArrowUp,
	ArrowUpDown,
	Copy,
	Download,
	FilePlus2,
	Folder,
	FolderPlus,
	RefreshCw,
	Save,
	Trash2,
	Upload,
} from "lucide-react"
import { ChangeEvent, useMemo, useRef, useState } from "react"
import {
	editorLanguageForPath,
	editorLanguageLabel,
	errorMessage,
	formatFileDate,
	formatFileSize,
	type WorkspaceFileContent,
	type WorkspaceFileEntry,
} from "@clara/shared"
import { clara } from "../client"
import { CodeEditor } from "../components/CodeEditor"
import { ErrorPane, LoadingPane } from "../components/DataState"
import { queryKeys } from "../query-keys"

export function FilesView() {
	const queryClient = useQueryClient()
	const [path, setPath] = useState("")
	const [selectedPath, setSelectedPath] = useState<string | null>(null)
	const [selectedEntry, setSelectedEntry] = useState<WorkspaceFileEntry | null>(null)
	const [draft, setDraft] = useState("")
	const [dirty, setDirty] = useState(false)
	const [notice, setNotice] = useState("")
	const [sort, setSort] = useState<FileSort>({ field: "name", direction: "ascending" })
	const uploadRef = useRef<HTMLInputElement>(null)

	const listingQuery = useQuery({
		queryKey: queryKeys.files.list(path),
		queryFn: () => clara.files.list(path),
	})
	const listing = listingQuery.data ?? null
	const entries = listing?.entries ?? []
	const directories = entries.filter((entry) => entry.type === "dir")
	const sortedEntries = useMemo(() => sortFileEntries(listing?.entries ?? [], sort), [listing, sort])
	const selected =
		selectedEntry && entries.some((entry) => entry.path === selectedEntry.path)
			? selectedEntry
			: selectedPath
				? (entries.find((entry) => entry.path === selectedPath) ?? selectedEntry)
				: null

	const contentQuery = useQuery({
		queryKey: queryKeys.files.content(selected?.path),
		queryFn: () => (selected?.type === "file" ? clara.files.read(selected.path) : Promise.resolve(null)),
		enabled: Boolean(selected?.type === "file"),
	})
	const preview = contentQuery.data ?? null

	const crumbs = useMemo(() => pathCrumbs(path), [path])
	const rawUrl = selected ? clara.files.rawUrl(selected.path) : ""

	const actionMutation = useMutation({
		mutationFn: (body: Parameters<typeof clara.files.action>[0]) => clara.files.action(body),
		onSuccess: async () => {
			setNotice("Done")
			await refreshListing()
		},
		onError: (error) => setNotice(errorMessage(error)),
	})

	const saveMutation = useMutation({
		mutationFn: async () => {
			if (!selected || !preview?.textLike) throw new Error("No editable file selected")
			if (preview.truncated) throw new Error("Truncated files are preview-only")
			if (preview.readOnly) throw new Error("Managed identity revisions are read-only in Files")
			return await clara.files.write(selected.path, draft)
		},
		onSuccess: async () => {
			setDirty(false)
			setNotice("Saved")
			await Promise.all([
				queryClient.invalidateQueries({ queryKey: queryKeys.files.list(path) }),
				queryClient.invalidateQueries({ queryKey: queryKeys.files.content(selected?.path) }),
			])
		},
		onError: (error) => setNotice(errorMessage(error)),
	})

	const uploadMutation = useMutation({
		mutationFn: (files: FileList) => clara.files.upload(path, files),
		onSuccess: async () => {
			setNotice("Uploaded")
			await refreshListing()
			if (uploadRef.current) uploadRef.current.value = ""
		},
		onError: (error) => {
			setNotice(errorMessage(error))
			if (uploadRef.current) uploadRef.current.value = ""
		},
	})

	// Load the previewed file into the editable draft when a new preview arrives, and drop a
	// selection that has disappeared from the listing. Both are render-phase syncs (not effects)
	// per React's "adjusting state when data changes" guidance — the query data is referentially
	// stable, so the identity/guard checks make these self-stabilizing with no cascading render.
	const [appliedPreview, setAppliedPreview] = useState(preview)
	if (preview !== appliedPreview) {
		setAppliedPreview(preview)
		setDraft(preview?.textLike ? preview.content : "")
		setDirty(false)
	}

	if (listing && selectedPath && !listing.entries.some((entry) => entry.path === selectedPath)) {
		setSelectedPath(null)
		setSelectedEntry(null)
		setDraft("")
		setDirty(false)
	}

	if (listingQuery.isLoading) return <LoadingPane label="Loading files" />
	if (listingQuery.isError)
		return <ErrorPane error={listingQuery.error} onRetry={() => void listingQuery.refetch()} />

	async function refreshListing() {
		await queryClient.invalidateQueries({ queryKey: queryKeys.files.list(path) })
	}

	function openPath(nextPath: string) {
		if (dirty && !confirm("Discard unsaved file changes?")) return
		setPath(nextPath)
		setSelectedPath(null)
		setSelectedEntry(null)
		setDraft("")
		setDirty(false)
		setNotice("")
	}

	function selectEntry(entry: WorkspaceFileEntry) {
		if (dirty && selected?.path !== entry.path && !confirm("Discard unsaved file changes?")) return
		setSelectedPath(entry.path)
		setSelectedEntry(entry)
		setNotice("")
		if (entry.type === "dir") {
			setDraft("")
			setDirty(false)
		}
	}

	function openEntry(entry: WorkspaceFileEntry) {
		if (entry.type === "dir") openPath(entry.path)
		else selectEntry(entry)
	}

	function createFile() {
		const name = prompt("File name")
		if (!name?.trim()) return
		actionMutation.mutate({ action: "file", path: joinPath(path, name.trim()), content: "" })
	}

	function createFolder() {
		const name = prompt("Folder name")
		if (!name?.trim()) return
		actionMutation.mutate({ action: "mkdir", path: joinPath(path, name.trim()) })
	}

	function renameSelected() {
		if (!selected) return
		const nextName = prompt("Rename", selected.name)
		if (!nextName?.trim() || nextName.trim() === selected.name) return
		actionMutation.mutate({
			action: "rename",
			path: selected.path,
			nextPath: joinPath(parentPath(selected.path), nextName.trim()),
		})
		setSelectedPath(null)
		setSelectedEntry(null)
	}

	function deleteSelected() {
		if (!selected) return
		const label = selected.type === "dir" ? "folder and everything inside" : "file"
		if (!confirm(`Delete ${label} @/${selected.path}?`)) return
		actionMutation.mutate({ action: "delete", path: selected.path })
		setSelectedPath(null)
		setSelectedEntry(null)
		setDraft("")
		setDirty(false)
	}

	async function copySelectedPath() {
		if (!selected) return
		await navigator.clipboard.writeText(`@/${selected.path}`)
		setNotice("Copied")
	}

	function uploadFiles(event: ChangeEvent<HTMLInputElement>) {
		const files = event.currentTarget.files
		if (!files || files.length === 0) return
		uploadMutation.mutate(files)
	}

	return (
		<Stack gap="md" className="files-workbench">
			<Group justify="space-between" align="flex-start">
				<div>
					<Text c="dimmed" size="sm">
						@/{path}
					</Text>
				</div>
				<Group gap="xs">
					<Tooltip label="Refresh">
						<ActionIcon
							aria-label="Refresh files"
							variant="light"
							onClick={() => void listingQuery.refetch()}
						>
							<RefreshCw size={16} />
						</ActionIcon>
					</Tooltip>
					<Button leftSection={<FolderPlus size={15} />} onClick={createFolder} variant="light">
						Folder
					</Button>
					<Button leftSection={<FilePlus2 size={15} />} onClick={createFile} variant="light">
						File
					</Button>
					<input ref={uploadRef} className="hidden-input" type="file" multiple onChange={uploadFiles} />
					<Button
						leftSection={<Upload size={15} />}
						onClick={() => uploadRef.current?.click()}
						loading={uploadMutation.isPending}
					>
						Upload
					</Button>
				</Group>
			</Group>

			{notice ? <StatusLine text={notice} error={isErrorNotice(notice)} /> : null}

			<div className="files-layout">
				<Card className="panel files-rail">
					<Group gap={4} className="path-crumbs">
						{crumbs.map((crumb, index) => (
							<Button
								key={crumb.path || "root"}
								size="xs"
								variant={crumb.path === path ? "filled" : "subtle"}
								onClick={() => openPath(crumb.path)}
							>
								{index === 0 ? "@" : crumb.label}
							</Button>
						))}
					</Group>
					<ScrollArea className="folder-scroll">
						<Stack gap="xs">
							<Button
								justify="flex-start"
								variant={!path ? "light" : "subtle"}
								onClick={() => openPath("")}
							>
								@/
							</Button>
							{listing?.parentPath !== null && listing?.parentPath !== undefined ? (
								<Button
									justify="flex-start"
									variant="subtle"
									onClick={() => openPath(listing.parentPath ?? "")}
								>
									../
								</Button>
							) : null}
							{directories.map((directory) => (
								<Button
									key={directory.path}
									justify="flex-start"
									leftSection={<Folder size={14} />}
									variant={directory.path === path ? "light" : "subtle"}
									onClick={() => openPath(directory.path)}
								>
									<span className="truncate">{directory.name}</span>
								</Button>
							))}
						</Stack>
					</ScrollArea>
				</Card>

				<Card className="panel files-table-panel">
					<FileTable
						entries={sortedEntries}
						sort={sort}
						onSort={(field) =>
							setSort((current) => ({
								field,
								direction:
									current.field === field
										? current.direction === "ascending"
											? "descending"
											: "ascending"
										: field === "name"
											? "ascending"
											: "descending",
							}))
						}
						selected={selected}
						onSelect={selectEntry}
						onOpen={openEntry}
					/>
				</Card>

				<Card className="panel file-preview-panel">
					<Group className="file-preview-toolbar" justify="space-between" align="flex-start">
						<div className="min-w-0">
							<Title order={2} lineClamp={1}>
								{selected?.name ?? "@/"}
							</Title>
							<Text size="xs" c="dimmed" lineClamp={1}>
								{selected ? `@/${selected.path}` : "workspace root"}
							</Text>
						</div>
						<Group gap="xs" wrap="nowrap">
							<Tooltip label="Copy path">
								<ActionIcon
									aria-label="Copy path"
									variant="light"
									disabled={!selected}
									onClick={() => void copySelectedPath()}
								>
									<Copy size={15} />
								</ActionIcon>
							</Tooltip>
							<Button size="xs" variant="light" disabled={!selected} onClick={renameSelected}>
								Rename
							</Button>
							<ActionIcon
								aria-label="Delete"
								color="red"
								variant="light"
								disabled={!selected}
								onClick={deleteSelected}
								loading={actionMutation.isPending}
							>
								<Trash2 size={15} />
							</ActionIcon>
						</Group>
					</Group>

					<FilePreview
						selected={selected}
						preview={preview}
						loading={contentQuery.isLoading}
						rawUrl={rawUrl}
						draft={draft}
						dirty={dirty}
						saving={saveMutation.isPending}
						onOpenDirectory={(entry) => openPath(entry.path)}
						onDraftChange={(value) => {
							setDraft(value)
							setDirty(true)
							setNotice("")
						}}
						onSave={() => saveMutation.mutate()}
					/>
				</Card>
			</div>
		</Stack>
	)
}

type FileSortField = "name" | "sizeBytes" | "updatedAt"
interface FileSort {
	field: FileSortField
	direction: "ascending" | "descending"
}

function sortFileEntries(entries: WorkspaceFileEntry[], sort: FileSort): WorkspaceFileEntry[] {
	const direction = sort.direction === "ascending" ? 1 : -1
	return [...entries].sort((a, b) => {
		if (a.type !== b.type) return a.type === "dir" ? -1 : 1
		if (sort.field === "name") return direction * a.name.localeCompare(b.name)
		const value = (entry: WorkspaceFileEntry) => {
			if (sort.field === "sizeBytes") return entry.sizeBytes
			const timestamp = entry.updatedAt === null ? NaN : Date.parse(entry.updatedAt)
			return Number.isFinite(timestamp) ? timestamp : null
		}
		const left = value(a),
			right = value(b)
		if (left === null && right !== null) return 1
		if (left !== null && right === null) return -1
		return (left !== null && right !== null ? direction * (left - right) : 0) || a.name.localeCompare(b.name)
	})
}

function FileTable({
	entries,
	sort,
	onSort,
	selected,
	onSelect,
	onOpen,
}: {
	entries: WorkspaceFileEntry[]
	sort: FileSort
	onSort: (field: FileSortField) => void
	selected: WorkspaceFileEntry | null
	onSelect: (entry: WorkspaceFileEntry) => void
	onOpen: (entry: WorkspaceFileEntry) => void
}) {
	return (
		<ScrollArea h="100%">
			<Table stickyHeader highlightOnHover className="files-table">
				<Table.Thead>
					<Table.Tr>
						{(
							[
								["name", "Name"],
								["sizeBytes", "Size"],
								["updatedAt", "Updated"],
							] as const
						).map(([field, label]) => {
							const active = sort.field === field
							const Icon = active ? (sort.direction === "ascending" ? ArrowUp : ArrowDown) : ArrowUpDown
							return (
								<Table.Th key={field} scope="col" aria-sort={active ? sort.direction : "none"}>
									<UnstyledButton onClick={() => onSort(field)} w="100%">
										<Group component="span" gap={6} wrap="nowrap">
											{label}
											<Icon size={14} aria-hidden="true" />
										</Group>
									</UnstyledButton>
								</Table.Th>
							)
						})}
					</Table.Tr>
				</Table.Thead>
				<Table.Tbody>
					{entries.map((entry) => (
						<Table.Tr
							key={entry.path}
							className={selected?.path === entry.path ? "selected-row" : ""}
							onClick={() => onSelect(entry)}
							onDoubleClick={() => onOpen(entry)}
						>
							<Table.Td>
								<Group gap="xs" wrap="nowrap">
									<Badge size="xs" variant="light" color={entry.type === "dir" ? "teal" : "gray"}>
										{entry.type === "dir" ? "/" : "."}
									</Badge>
									<Text size="sm" lineClamp={1}>
										{entry.name}
									</Text>
								</Group>
							</Table.Td>
							<Table.Td>{formatFileSize(entry.sizeBytes)}</Table.Td>
							<Table.Td>{formatFileDate(entry.updatedAt)}</Table.Td>
						</Table.Tr>
					))}
					{entries.length === 0 ? (
						<Table.Tr>
							<Table.Td colSpan={3}>
								<Text c="dimmed" size="sm">
									Empty folder.
								</Text>
							</Table.Td>
						</Table.Tr>
					) : null}
				</Table.Tbody>
			</Table>
		</ScrollArea>
	)
}

function FilePreview({
	selected,
	preview,
	loading,
	rawUrl,
	draft,
	dirty,
	saving,
	onOpenDirectory,
	onDraftChange,
	onSave,
}: {
	selected: WorkspaceFileEntry | null
	preview: WorkspaceFileContent | null
	loading: boolean
	rawUrl: string
	draft: string
	dirty: boolean
	saving: boolean
	onOpenDirectory: (entry: WorkspaceFileEntry) => void
	onDraftChange: (value: string) => void
	onSave: () => void
}) {
	if (loading) return <LoadingPane label="Loading preview" />
	if (!selected) {
		return (
			<div className="empty-state">
				<Text fw={800}>No selection</Text>
				<Text c="dimmed" size="sm">
					Select a file or folder.
				</Text>
			</div>
		)
	}
	if (selected.type === "dir") {
		return (
			<Stack p="md">
				<Badge color="teal" variant="light" w="fit-content">
					folder
				</Badge>
				<MetaGrid
					rows={[
						["Updated", formatFileDate(selected.updatedAt)],
						["Path", `@/${selected.path}`],
					]}
				/>
				<Button leftSection={<Folder size={15} />} onClick={() => onOpenDirectory(selected)}>
					Open Folder
				</Button>
			</Stack>
		)
	}
	if (preview?.image) {
		return (
			<ScrollArea className="file-preview-body">
				<Stack p="md">
					<Image src={rawUrl} alt={selected.name} fit="contain" className="preview-image" />
					<MetaGrid
						rows={[
							["Type", preview.mimeType],
							["Size", formatFileSize(preview.sizeBytes)],
							["Updated", formatFileDate(preview.updatedAt)],
						]}
					/>
				</Stack>
			</ScrollArea>
		)
	}
	if (preview?.textLike) {
		const language = editorLanguageForPath(selected.path)
		return (
			<div className="file-editor-pane">
				<Group justify="space-between" className="file-editor-bar">
					<Text size="xs" c="dimmed">
						{editorLanguageLabel(language)} · {formatFileSize(preview.sizeBytes)}
						{preview.truncated ? " · truncated preview only" : ""}
					</Text>
					<Button
						size="xs"
						leftSection={<Save size={14} />}
						disabled={!dirty || preview.truncated || preview.readOnly}
						loading={saving}
						onClick={onSave}
					>
						{preview.readOnly ? "Read-only" : dirty ? "Save" : "Saved"}
					</Button>
				</Group>
				{preview.truncated ? <StatusLine text="Large files are preview-only here." /> : null}
				{preview.readOnly ? (
					<StatusLine text="Identity revisions are read-only here. Use Settings to save a new version." />
				) : null}
				<div className="file-editor-textarea">
					<CodeEditor
						value={draft}
						onChange={onDraftChange}
						documentId={selected.path}
						filename={selected.name}
						language={language}
						disabled={preview.truncated || preview.readOnly}
						ariaLabel={`File content for ${selected.name}`}
						fillHeight
					/>
				</div>
			</div>
		)
	}
	return (
		<Stack p="md">
			<Badge variant="light" color="gray" w="fit-content">
				binary
			</Badge>
			<MetaGrid
				rows={[
					["Size", formatFileSize(selected.sizeBytes)],
					["Updated", formatFileDate(selected.updatedAt)],
				]}
			/>
			<Button component="a" href={rawUrl} target="_blank" rel="noreferrer" leftSection={<Download size={15} />}>
				Open Raw
			</Button>
		</Stack>
	)
}

function MetaGrid({ rows }: { rows: [string, string][] }) {
	return (
		<div className="meta-grid">
			{rows.map(([label, value]) => (
				<div key={label}>
					<Text size="xs" c="dimmed">
						{label}
					</Text>
					<Text size="sm" className="truncate">
						{value}
					</Text>
				</div>
			))}
		</div>
	)
}

function StatusLine({ text, error = false }: { text: string; error?: boolean }) {
	return (
		<div className={error ? "status-banner error" : "status-banner"}>
			<Text size="sm">{text}</Text>
		</div>
	)
}

function pathCrumbs(value: string): { label: string; path: string }[] {
	const parts = value.split("/").filter(Boolean)
	const crumbs = [{ label: "@", path: "" }]
	let current = ""
	for (const part of parts) {
		current = joinPath(current, part)
		crumbs.push({ label: part, path: current })
	}
	return crumbs
}

function joinPath(parent: string, name: string): string {
	return [parent.replace(/\/+$/, ""), name.replace(/^\/+/, "")].filter(Boolean).join("/")
}

function parentPath(value: string): string {
	const parts = value.split("/").filter(Boolean)
	parts.pop()
	return parts.join("/")
}

function isErrorNotice(value: string): boolean {
	return /\b(error|failed|cannot|must|denied|not found|exists)\b/i.test(value)
}

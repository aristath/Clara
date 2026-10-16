import {
	ActionIcon,
	Badge,
	Button,
	Card,
	Checkbox,
	Group,
	ScrollArea,
	SimpleGrid,
	Stack,
	TagsInput,
	Text,
	Textarea,
	TextInput,
	Title,
	Tooltip,
} from "@mantine/core"
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query"
import { Brain, Plus, RefreshCw, Save, Search, ShieldPlus, Trash2, X } from "lucide-react"
import { FormEvent, useMemo, useState } from "react"
import { errorStatus, formatMemoryTime, type MemoryRecord, type MemoryStats } from "@clara/shared"
import { clara } from "../client"
import { CodeEditor } from "../components/CodeEditor"
import { ErrorPane, LoadingPane } from "../components/DataState"
import { MetricCard } from "../components/MetricCard"
import { queryKeys } from "../query-keys"
import { MemoryEvidence } from "./MemoryEvidence"

const pageSize = 25
const emptyMemorySearch: MemorySearchState = {
	query: "",
	domain: "",
	kind: "",
	tag: "",
	metadataField: "",
	metadataValue: "",
	category: "",
}

interface MemorySearchState {
	category: string
	query: string
	domain: string
	kind: string
	tag: string
	metadataField: string
	metadataValue: string
}

export function MemoryView() {
	const queryClient = useQueryClient()
	const [selectedId, setSelectedId] = useState<string | null>(null)
	const [query, setQuery] = useState("")
	const [domain, setDomain] = useState("")
	const [kind, setKind] = useState("")
	const [tag, setTag] = useState("")
	const [category, setCategory] = useState("")
	const [metadataField, setMetadataField] = useState("")
	const [metadataValue, setMetadataValue] = useState("")
	const [submittedSearch, setSubmittedSearch] = useState<MemorySearchState>(emptyMemorySearch)
	const [offset, setOffset] = useState(0)
	const [notice, setNotice] = useState("")

	const [newContent, setNewContent] = useState("")
	const [newTitle, setNewTitle] = useState("")
	const [newCategories, setNewCategories] = useState<string[]>([])
	const [newOriginal, setNewOriginal] = useState("")
	const [newTags, setNewTags] = useState<string[]>([])
	const [newMetadata, setNewMetadata] = useState("{}")

	const filters = useMemo(() => buildFilters(submittedSearch), [submittedSearch])

	const statsQuery = useQuery({
		queryKey: queryKeys.memory.stats,
		queryFn: () => clara.memory.stats(),
		refetchInterval: 30_000,
	})
	const memoriesQuery = useQuery({
		queryKey: queryKeys.memory.list(submittedSearch.query, filters, offset),
		queryFn: () => clara.memory.list({ query: submittedSearch.query, filters, limit: pageSize, offset }),
	})
	const memories = memoriesQuery.data?.items ?? []
	const total = memoriesQuery.data?.total ?? 0
	const source = memoriesQuery.data?.source ?? statsQuery.data?.source ?? "memory"
	const page = Math.floor(offset / pageSize) + 1
	const maxPage = Math.max(1, Math.ceil(total / pageSize))
	const activeId =
		selectedId && memories.some((memory) => memory.id === selectedId) ? selectedId : (memories[0]?.id ?? null)

	const detailQuery = useQuery({
		queryKey: queryKeys.memory.detail(activeId),
		queryFn: () => (activeId ? clara.memory.get(activeId) : Promise.resolve(null)),
		enabled: Boolean(activeId),
	})
	const selected = detailQuery.data ?? memories.find((memory) => memory.id === activeId) ?? null

	const createMutation = useMutation({
		mutationFn: async () =>
			clara.memory.create({
				content: requiredContent(newContent),
				tags: normalizeTags(newTags),
				metadata: categorizedMetadata(newMetadata, newCategories),
				...(newTitle.trim() ? { title: newTitle.trim() } : {}),
				...(newOriginal.trim() ? { originalAccount: newOriginal } : {}),
			}),
		onSuccess: async (result) => {
			setNotice("Created")
			setNewContent("")
			setNewTitle("")
			setNewCategories([])
			setNewOriginal("")
			setNewTags([])
			setNewMetadata("{}")
			setSelectedId(result.id)
			await refreshMemory(queryClient)
		},
		onError: (error) => setNotice(errorMessage(error)),
	})

	const updateMutation = useMutation({
		mutationFn: async (input: MemoryEdit) =>
			clara.memory.update(input.id, {
				expectedHash: input.expectedHash,
				content: requiredContent(input.content),
				tags: normalizeTags(input.tags),
				metadata: categorizedMetadata(input.metadata, input.categories),
				title: input.title,
				...(input.replaceEvidence
					? { originalAccount: input.originalAccount.trim() ? input.originalAccount : null }
					: {}),
			}),
		onSuccess: async (memory) => {
			setNotice("Saved")
			setSelectedId(memory.id)
			queryClient.setQueryData(queryKeys.memory.detail(memory.id), memory)
			await refreshMemory(queryClient)
		},
		onError: async (error, input) => {
			setNotice(`Save failed: ${errorMessage(error)}`)
			if (errorStatus(error) === 409)
				await queryClient.invalidateQueries({ queryKey: queryKeys.memory.detail(input.id) })
		},
	})

	const reinforceMutation = useMutation({
		mutationFn: async (id: string) => clara.memory.reinforce(id, 0.05),
		onSuccess: async () => {
			setNotice("Reinforced")
			await refreshMemory(queryClient)
		},
		onError: (error) => setNotice(errorMessage(error)),
	})

	const deleteMutation = useMutation({
		mutationFn: async (id: string) => {
			await clara.memory.delete(id)
			return id
		},
		onSuccess: async (id) => {
			setNotice("Deleted")
			setSelectedId(null)
			queryClient.removeQueries({ queryKey: queryKeys.memory.detail(id) })
			await refreshMemory(queryClient)
		},
		onError: (error) => setNotice(errorMessage(error)),
	})

	// Drop a selection that has dropped out of the current result set. Render-phase guard
	// (not an effect): once the selection is valid again the condition is false.
	if (selectedId && !memories.some((memory) => memory.id === selectedId)) {
		setSelectedId(memories[0]?.id ?? null)
	}

	if (statsQuery.isLoading && memoriesQuery.isLoading) return <LoadingPane label="Loading memory" />
	if (statsQuery.isError) return <ErrorPane error={statsQuery.error} onRetry={() => void statsQuery.refetch()} />
	if (memoriesQuery.isError)
		return <ErrorPane error={memoriesQuery.error} onRetry={() => void memoriesQuery.refetch()} />

	function submitSearch(event: FormEvent) {
		event.preventDefault()
		const nextSearch = {
			category,
			query,
			domain,
			kind,
			tag,
			metadataField,
			metadataValue,
		}
		setOffset(0)
		setSelectedId(null)
		setSubmittedSearch(nextSearch)
		if (offset === 0 && sameSearch(nextSearch, submittedSearch)) void memoriesQuery.refetch()
	}

	function clearSearch() {
		setQuery("")
		setDomain("")
		setKind("")
		setTag("")
		setCategory("")
		setMetadataField("")
		setMetadataValue("")
		setOffset(0)
		setSelectedId(null)
		setSubmittedSearch(emptyMemorySearch)
	}

	function deleteSelected() {
		if (!selected) return
		if (!confirm("Delete this memory record?")) return
		deleteMutation.mutate(selected.id)
	}

	return (
		<Stack gap="md" className="memory-workbench">
			<Group justify="space-between" align="flex-start">
				<div>
					<Text c="dimmed" size="sm">
						{memoryStoreLabel(statsQuery.data)}
					</Text>
				</div>
				<Group gap="xs">
					<Tooltip label="Refresh memory">
						<ActionIcon
							aria-label="Refresh memory"
							variant="light"
							onClick={() => void refreshMemory(queryClient)}
						>
							<RefreshCw size={16} />
						</ActionIcon>
					</Tooltip>
				</Group>
			</Group>

			<SimpleGrid cols={{ base: 1, sm: 2, lg: 4 }} spacing="md">
				<MetricCard
					label="Memories"
					value={statsQuery.data?.totalMemories ?? "..."}
					detail={`${statsQuery.data?.recentMemories ?? 0} added in 24h`}
				/>
				<MetricCard label="Results" value={total} detail={`page ${page}/${maxPage}`} />
				<MetricCard
					label="Salience"
					value={statsQuery.data?.avgSalience ?? "..."}
					detail={salienceRange(statsQuery.data)}
				/>
				<MetricCard
					label="Backend"
					value={statsQuery.data?.backend ?? source}
					detail={statsQuery.data?.baseUrl ?? statsQuery.data?.dbPath ?? source}
				/>
			</SimpleGrid>

			{notice ? <StatusLine text={notice} error={isErrorNotice(notice)} /> : null}

			<form className="memory-filter-bar" onSubmit={submitSearch}>
				<TextInput
					value={query}
					onChange={(event) => setQuery(event.currentTarget.value)}
					placeholder="Search text"
					leftSection={<Search size={14} />}
				/>
				<TextInput
					value={domain}
					onChange={(event) => setDomain(event.currentTarget.value)}
					placeholder="domain"
				/>
				<TextInput
					value={kind}
					onChange={(event) => setKind(event.currentTarget.value)}
					placeholder="record kind"
					aria-label="Memory kind filter"
				/>
				<TextInput
					value={category}
					onChange={(event) => setCategory(event.currentTarget.value)}
					placeholder="category (e.g. user-history)"
					aria-label="Memory category filter"
				/>
				<TextInput value={tag} onChange={(event) => setTag(event.currentTarget.value)} placeholder="tag" />
				<TextInput
					value={metadataField}
					onChange={(event) => setMetadataField(event.currentTarget.value)}
					placeholder="metadata field"
				/>
				<TextInput
					value={metadataValue}
					onChange={(event) => setMetadataValue(event.currentTarget.value)}
					placeholder="metadata value"
				/>
				<Button type="submit" leftSection={<Search size={15} />} loading={memoriesQuery.isFetching}>
					Search
				</Button>
				<ActionIcon aria-label="Clear filters" variant="light" onClick={clearSearch}>
					<X size={16} />
				</ActionIcon>
			</form>

			<div className="memory-layout">
				<Card className="panel memory-list-panel">
					<Group justify="space-between" className="memory-list-head">
						<Text size="xs" c="dimmed">
							{total} results · {source}
						</Text>
						<Text size="xs" c="dimmed">
							page {page}/{maxPage}
						</Text>
					</Group>
					<ScrollArea className="memory-list-scroll">
						<Stack gap="xs" p="xs">
							{memories.map((memory) => (
								<MemoryButton
									key={memory.id}
									memory={memory}
									active={memory.id === activeId}
									onClick={() => setSelectedId(memory.id)}
								/>
							))}
							{memories.length === 0 ? (
								<Text c="dimmed" size="sm" p="md">
									No memories matched.
								</Text>
							) : null}
						</Stack>
					</ScrollArea>
					<Group justify="space-between" className="memory-pager">
						<Button
							variant="light"
							disabled={offset === 0 || memoriesQuery.isFetching}
							onClick={() => setOffset(Math.max(0, offset - pageSize))}
						>
							Prev
						</Button>
						<Button
							variant="light"
							disabled={offset + pageSize >= total || memoriesQuery.isFetching}
							onClick={() => setOffset(offset + pageSize)}
						>
							Next
						</Button>
					</Group>
				</Card>

				<Card className="panel memory-detail-panel">
					<MemoryDetail
						selected={selected}
						loading={detailQuery.isLoading}
						actionBusy={updateMutation.isPending || reinforceMutation.isPending || deleteMutation.isPending}
						onSave={(input) => updateMutation.mutateAsync(input)}
						onReinforce={() => selected && reinforceMutation.mutate(selected.id)}
						onDelete={deleteSelected}
					/>
				</Card>

				<Card className="panel memory-create-panel">
					<form
						onSubmit={(event) => {
							event.preventDefault()
							createMutation.mutate()
						}}
					>
						<Stack gap="sm">
							<Group gap="xs">
								<Brain size={17} />
								<Title order={2}>Add Memory</Title>
							</Group>
							<TextInput
								label="Title (optional)"
								value={newTitle}
								onChange={(event) => setNewTitle(event.currentTarget.value)}
							/>
							<TagsInput
								label="Category labels"
								description="Optional labels; add any useful category, such as user-history, preference or lesson."
								value={newCategories}
								onChange={setNewCategories}
								clearable
							/>
							<Textarea
								label="Standalone memory"
								description="Write the memory so it makes sense without the original conversation."
								value={newContent}
								onChange={(event) => setNewContent(event.currentTarget.value)}
								minRows={6}
								autosize
							/>
							<Textarea
								label="Original account (optional)"
								description="Original words to keep alongside this memory; supplied without a chat reference."
								value={newOriginal}
								onChange={(event) => setNewOriginal(event.currentTarget.value)}
								minRows={3}
								autosize
							/>
							<TagsInput label="Tags" value={newTags} onChange={setNewTags} clearable />
							<Stack gap={4} className="memory-json-editor">
								<Text size="sm" fw={500}>
									Metadata JSON
								</Text>
								<CodeEditor
									value={newMetadata}
									onChange={setNewMetadata}
									documentId="new-memory-metadata"
									filename="metadata.json"
									language="json"
									ariaLabel="New memory metadata JSON"
									minHeight="220px"
								/>
							</Stack>
							<Button
								type="submit"
								leftSection={<Plus size={15} />}
								loading={createMutation.isPending}
								disabled={!newContent.trim()}
							>
								Add
							</Button>
						</Stack>
					</form>
				</Card>
			</div>
		</Stack>
	)
}

function StatusLine({ text, error = false }: { text: string; error?: boolean }) {
	return (
		<div className={error ? "status-banner error" : "status-banner"}>
			<Text size="sm">{text}</Text>
		</div>
	)
}

function MemoryButton({ memory, active, onClick }: { memory: MemoryRecord; active: boolean; onClick: () => void }) {
	const metadata = objectMetadata(memory.metadata)
	const domain = stringValue(metadata.domain) || "memory"
	const label =
		stringValue(memory.title) ||
		stringValue(metadata.symbol) ||
		stringValue(metadata.kind) ||
		shortMemoryId(memory.id)
	return (
		<button className={active ? "memory-row-button active" : "memory-row-button"} type="button" onClick={onClick}>
			<Group justify="space-between" wrap="nowrap" align="flex-start">
				<Badge variant="light" color="teal">
					{domain}
				</Badge>
				<Text size="xs" c="dimmed">
					{memoryPercent(memory.salience)}
				</Text>
			</Group>
			<Group gap={4}>
				{memory.kind && (
					<Badge variant="light" size="xs">
						Kind: {memory.kind}
					</Badge>
				)}
				{memoryCategories(memory).map((category) => (
					<Badge key={category} variant="outline" size="xs">
						{category}
					</Badge>
				))}
			</Group>
			<Text size="sm" lineClamp={2}>
				{memory.content}
			</Text>
			<Text size="xs" c="dimmed" lineClamp={1}>
				{label} · {shortMemoryId(memory.id)} ·{" "}
				{formatMemoryTime(memory.updated_at ?? memory.created_at ?? null)}
			</Text>
		</button>
	)
}

function MemoryDetail({
	selected,
	loading,
	actionBusy,
	onSave,
	onReinforce,
	onDelete,
}: {
	selected: MemoryRecord | null
	loading: boolean
	actionBusy: boolean
	onSave: (input: MemoryEdit) => Promise<MemoryRecord>
	onReinforce: () => void
	onDelete: () => void
}) {
	const [content, setContent] = useState(selected?.content ?? "")
	const [title, setTitle] = useState(selected?.title ?? "")
	const [categories, setCategories] = useState<string[]>(selected ? memoryCategories(selected) : [])
	const [replaceEvidence, setReplaceEvidence] = useState(false)
	const [originalAccount, setOriginalAccount] = useState("")
	const [tags, setTags] = useState<string[]>(
		Array.isArray(selected?.tags) ? selected.tags.filter((item): item is string => typeof item === "string") : [],
	)
	const [metadata, setMetadata] = useState(selected ? editableMetadata(selected) : "{}")

	const [appliedSelected, setAppliedSelected] = useState(selected)
	const hasDraft =
		appliedSelected !== null &&
		(content !== appliedSelected.content ||
			title !== (appliedSelected.title ?? "") ||
			JSON.stringify(categories) !== JSON.stringify(memoryCategories(appliedSelected)) ||
			JSON.stringify(tags) !== JSON.stringify(Array.isArray(appliedSelected.tags) ? appliedSelected.tags : []) ||
			metadata !== editableMetadata(appliedSelected) ||
			replaceEvidence)
	function applyMemory(memory: MemoryRecord | null) {
		setAppliedSelected(memory)
		setReplaceEvidence(false)
		setOriginalAccount("")
		setTitle(memory?.title ?? "")
		setCategories(memory ? memoryCategories(memory) : [])
		setContent(memory?.content ?? "")
		setTags(
			Array.isArray(memory?.tags) ? memory.tags.filter((item): item is string => typeof item === "string") : [],
		)
		setMetadata(memory ? editableMetadata(memory) : "{}")
	}
	// Background updates must not replace an unsaved draft or its original write version.
	if (selected !== appliedSelected && (selected?.id !== appliedSelected?.id || !hasDraft)) applyMemory(selected)

	async function saveDraft() {
		if (!selected || !appliedSelected?.hash) return
		try {
			const saved = await onSave({
				id: selected.id,
				expectedHash: appliedSelected.hash,
				content,
				tags,
				metadata,
				title: title.trim() || memoryTitle(appliedSelected),
				categories,
				replaceEvidence,
				originalAccount,
			})
			applyMemory(saved)
		} catch {
			// The mutation reports the failure; leave the draft and its write version intact.
		}
	}

	if (loading) return <LoadingPane label="Loading memory" />
	if (!selected) {
		return (
			<div className="empty-state">
				<Text fw={800}>No memory selected</Text>
				<Text c="dimmed" size="sm">
					Select a memory record.
				</Text>
			</div>
		)
	}

	return (
		<ScrollArea h="100%">
			<Stack gap="md" p="md">
				<Group justify="space-between" align="flex-start">
					<div className="min-w-0">
						<Text size="xs" c="dimmed" lineClamp={1}>
							{selected.id}
						</Text>
						<Title order={2} lineClamp={1}>
							{memoryTitle(selected)}
						</Title>
					</div>
					<Group gap="xs">
						<Button
							leftSection={<Save size={15} />}
							onClick={() => void saveDraft()}
							disabled={!appliedSelected?.hash}
							loading={actionBusy}
						>
							Save
						</Button>
						<Button
							leftSection={<ShieldPlus size={15} />}
							variant="light"
							onClick={onReinforce}
							disabled={actionBusy}
						>
							Reinforce
						</Button>
						<ActionIcon
							aria-label="Delete memory"
							color="red"
							variant="light"
							onClick={onDelete}
							disabled={actionBusy}
						>
							<Trash2 size={16} />
						</ActionIcon>
					</Group>
				</Group>

				{hasDraft && selected.hash !== appliedSelected?.hash && (
					<Stack gap="xs">
						<Text role="status" c="orange" size="sm">
							This memory changed elsewhere. Your draft is kept; review the latest version before saving.
						</Text>
						<Button variant="light" size="xs" onClick={() => applyMemory(selected)}>
							Discard draft and load latest version
						</Button>
					</Stack>
				)}

				<TextInput label="Title" value={title} onChange={(event) => setTitle(event.currentTarget.value)} />
				<TagsInput
					label="Category labels"
					description="Optional and editable; add any category that helps you find this memory."
					value={categories}
					onChange={setCategories}
					clearable
				/>
				<Textarea
					label="Standalone memory"
					description="Editing this text keeps attached originals and sources unless you explicitly replace them below."
					value={content}
					onChange={(event) => setContent(event.currentTarget.value)}
					minRows={8}
					autosize
				/>

				<SimpleGrid cols={{ base: 1, sm: 3 }} spacing="sm">
					<MemoryFact label="Created" value={formatMemoryTime(selected.created_at ?? null)} />
					<MemoryFact label="Updated" value={formatMemoryTime(selected.updated_at ?? null)} />
					<MemoryFact label="Last Seen" value={formatMemoryTime(selected.last_seen_at ?? null)} />
					<MemoryFact label="Salience" value={selected.salience?.toFixed(4) ?? "unknown"} />
					<MemoryFact label="Decay" value={selected.decay_lambda?.toFixed(4) ?? "unknown"} />
					<MemoryFact label="Version" value={String(selected.version ?? "unknown")} />
				</SimpleGrid>

				<MemoryEvidence key={selected.id} memory={selected} />
				<Checkbox
					label="Replace attached evidence"
					checked={replaceEvidence}
					onChange={(event) => setReplaceEvidence(event.currentTarget.checked)}
				/>
				{replaceEvidence && (
					<Textarea
						label="Replacement original account"
						description="Replaces all original accounts and supporting references. Leave blank to clear attached evidence."
						value={originalAccount}
						onChange={(event) => setOriginalAccount(event.currentTarget.value)}
						minRows={3}
						autosize
					/>
				)}
				<TagsInput label="Tags" value={tags} onChange={setTags} clearable />
				<Stack gap={4} className="memory-json-editor">
					<Text size="sm" fw={500}>
						Metadata JSON
					</Text>
					<CodeEditor
						value={metadata}
						onChange={setMetadata}
						documentId={`${selected.id}-metadata`}
						filename="metadata.json"
						language="json"
						ariaLabel="Memory metadata JSON"
						minHeight="260px"
					/>
				</Stack>
			</Stack>
		</ScrollArea>
	)
}

function MemoryFact({ label, value }: { label: string; value: string }) {
	return (
		<div className="memory-fact">
			<Text size="xs" c="dimmed">
				{label}
			</Text>
			<Text size="sm" fw={700} lineClamp={1}>
				{value}
			</Text>
		</div>
	)
}

function buildFilters(input: {
	category: string
	domain: string
	kind: string
	tag: string
	metadataField: string
	metadataValue: string
}) {
	const filters: Record<string, string | string[]> = {}
	if (input.category.trim()) filters.memory_type = input.category.trim()
	if (input.domain.trim()) filters.domain = input.domain.trim()
	if (input.kind.trim()) filters.kind = input.kind.trim()
	const tags = input.tag
		.split(",")
		.map((item) => item.trim())
		.filter(Boolean)
	if (tags.length > 0) filters.tag = tags
	if (input.metadataField.trim() && input.metadataValue.trim()) {
		filters[input.metadataField.trim()] = input.metadataValue.trim()
	}
	return filters
}

function sameSearch(left: MemorySearchState, right: MemorySearchState): boolean {
	return (
		left.query === right.query &&
		left.category === right.category &&
		left.domain === right.domain &&
		left.kind === right.kind &&
		left.tag === right.tag &&
		left.metadataField === right.metadataField &&
		left.metadataValue === right.metadataValue
	)
}

async function refreshMemory(queryClient: ReturnType<typeof useQueryClient>) {
	await Promise.all([
		queryClient.invalidateQueries({ queryKey: queryKeys.memory.stats }),
		queryClient.invalidateQueries({ queryKey: queryKeys.memory.listAll }),
		queryClient.invalidateQueries({ queryKey: queryKeys.memory.all }),
	])
}

function requiredContent(value: string): string {
	const content = value.trim()
	if (!content) throw new Error("content is required")
	return content
}

function normalizeTags(value: string[]): string[] {
	return [...new Set(value.map((item) => item.trim()).filter(Boolean))]
}

function parseMetadata(value: string): Record<string, unknown> {
	const parsed = parseJson(value, {})
	if (!parsed || typeof parsed !== "object" || Array.isArray(parsed))
		throw new Error("metadata must be a JSON object")
	return parsed as Record<string, unknown>
}

function parseJson(value: string, fallback: unknown): unknown {
	const trimmed = value.trim()
	if (!trimmed) return fallback
	return JSON.parse(trimmed)
}

function jsonDraft(value: unknown, fallback: unknown): string {
	return JSON.stringify(value === null || value === undefined || value === "" ? fallback : value, null, 2)
}

function objectMetadata(value: unknown): Record<string, unknown> {
	return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {}
}

function stringValue(value: unknown): string {
	return typeof value === "string" ? value.trim() : ""
}

function memoryTitle(memory: MemoryRecord): string {
	const metadata = objectMetadata(memory.metadata)
	return (
		stringValue(memory.title) ||
		stringValue(metadata.domain) ||
		stringValue(metadata.symbol) ||
		stringValue(metadata.kind) ||
		"memory"
	)
}

function memoryStoreLabel(stats: MemoryStats | undefined): string {
	if (!stats) return "loading memory store"
	return stats.baseUrl ?? stats.dbPath ?? stats.backend ?? stats.source
}

function salienceRange(stats: MemoryStats | undefined): string {
	if (!stats?.decayStats) return "no decay stats"
	return `${stats.decayStats.minSalience} min · ${stats.decayStats.maxSalience} max`
}

function shortMemoryId(id: string): string {
	return id.slice(0, 8)
}

function memoryPercent(value: number | null | undefined): string {
	if (value === null || value === undefined) return "?"
	return `${Math.round(value * 100)}%`
}

function errorMessage(error: unknown): string {
	if (error instanceof SyntaxError) return `Invalid JSON: ${error.message}`
	return error instanceof Error ? error.message : String(error)
}

function isErrorNotice(value: string): boolean {
	return /\b(error|failed|invalid|required|must|not found)\b/i.test(value)
}

interface MemoryEdit {
	expectedHash: string
	id: string
	content: string
	tags: string[]
	metadata: string
	title: string
	categories: string[]
	replaceEvidence: boolean
	originalAccount: string
}

function memoryCategories(memory: MemoryRecord): string[] {
	const values = memory.taxonomies?.memory_type
	if (values) return values.flatMap((value) => (value.type === "text" && value.text ? [value.text] : []))
	const category = objectMetadata(memory.metadata).memory_type
	return Array.isArray(category)
		? category.filter((value): value is string => typeof value === "string")
		: typeof category === "string"
			? [category]
			: []
}

function categorizedMetadata(raw: string, categories: string[]): Record<string, unknown> {
	const metadata = parseMetadata(raw)
	delete metadata.memory_type
	const labels = normalizeTags(categories)
	if (labels.length) metadata.memory_type = labels.length === 1 ? labels[0] : labels
	return metadata
}

function editableMetadata(memory: MemoryRecord): string {
	const metadata = { ...objectMetadata(memory.metadata) }
	delete metadata.memory_type
	delete metadata.tags
	return jsonDraft(metadata, {})
}

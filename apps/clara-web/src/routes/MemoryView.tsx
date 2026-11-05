import { SongyaMemoryView } from "./SongyaMemoryView"
import "./memory.css"
import { ActionIcon, Badge, Button, Group, Modal, Stack, Tabs, Text, TextInput, Title } from "@mantine/core"
import { useQuery, useQueryClient } from "@tanstack/react-query"
import {
	ChevronLeft,
	ChevronRight,
	FlaskConical,
	Library,
	Plus,
	RefreshCw,
	Search,
	SlidersHorizontal,
	X,
} from "lucide-react"
import { useRef, useState } from "react"
import type { MemoryRecord } from "@clara/shared"
import { clara } from "../client"
import { ErrorPane, LoadingPane } from "../components/DataState"
import { queryKeys } from "../query-keys"
import { MemoryEditor } from "./MemoryEditor"
import { MemoryRecallTester, recallPreviewKey } from "./MemoryRecallTester"

const pageSize = 25
const emptySearch = { query: "", category: "", domain: "", kind: "", tag: "", metadataField: "", metadataValue: "" }
export function MemoryView() {
	const configuration = useQuery({
		queryKey: [...queryKeys.settings, "memory"],
		queryFn: () => clara.memory.configuration(),
	})
	if (configuration.isError)
		return <ErrorPane error={configuration.error} onRetry={() => void configuration.refetch()} />
	if (!configuration.data) return <LoadingPane />
	return configuration.data.engine === "songya" ? (
		<SongyaMemoryView owners={configuration.data.owners} />
	) : (
		<LegacyMemoryView />
	)
}
function LegacyMemoryView() {
	const queryClient = useQueryClient()
	const [tab, setTab] = useState<string | null>("browse")
	const [search, setSearch] = useState(emptySearch)
	const [submitted, setSubmitted] = useState(emptySearch)
	const [filtersOpen, setFiltersOpen] = useState(false)
	const [offset, setOffset] = useState(0)
	const [editor, setEditor] = useState<{ id: string | null; ids: string[] } | null>(null)
	const [notice, setNotice] = useState("")
	const [createdId, setCreatedId] = useState<string | null>(null)
	const list = useRef<HTMLDivElement>(null)
	const listPosition = useRef(0)
	const stats = useQuery({ queryKey: queryKeys.memory.stats, queryFn: () => clara.memory.stats() })
	const filters = buildFilters(submitted)
	const memories = useQuery({
		queryKey: queryKeys.memory.list(submitted.query, filters, offset),
		queryFn: () => clara.memory.list({ query: submitted.query, filters, limit: pageSize, offset }),
	})
	const items = memories.data?.items ?? []
	const total = memories.data?.total ?? 0
	const filtered = Object.keys(filters).length
	const page = Math.floor(offset / pageSize) + 1
	const maxPage = Math.max(1, Math.ceil(total / pageSize))
	const index = editor?.id ? editor.ids.indexOf(editor.id) : -1
	function open(id: string | null, ids = items.map((item) => item.id)) {
		if (tab === "browse") listPosition.current = list.current?.scrollTop ?? 0
		setEditor({ id, ids: id ? ids : [] })
	}
	function close() {
		setEditor(null)
		requestAnimationFrame(() => {
			if (tab === "browse" && list.current) list.current.scrollTop = listPosition.current
		})
	}
	async function refresh() {
		await Promise.all([
			queryClient.invalidateQueries({ queryKey: queryKeys.memory.listAll }),
			queryClient.invalidateQueries({ queryKey: queryKeys.memory.stats }),
			queryClient.invalidateQueries({ queryKey: recallPreviewKey }),
		])
	}
	function applySearch() {
		setNotice("")
		setOffset(0)
		setSubmitted(search)
		setFiltersOpen(false)
		if (list.current) list.current.scrollTop = 0
		if (JSON.stringify(search) === JSON.stringify(submitted) && offset === 0) void memories.refetch()
	}
	function turnPage(next: number) {
		setOffset(next)
		if (list.current) list.current.scrollTop = 0
	}
	function pagination(position: "top" | "bottom") {
		return (
			<nav aria-label={`Memory pages, ${position}`} className={`memory-pager memory-pager-${position}`}>
				<Group justify="space-between" wrap="nowrap">
					<Button
						variant="default"
						size="sm"
						leftSection={<ChevronLeft size={17} />}
						disabled={offset === 0 || memories.isFetching}
						onClick={() => turnPage(Math.max(0, offset - pageSize))}
					>
						Previous
					</Button>
					<Text size="sm" c="dimmed">
						{page} / {maxPage}
					</Text>
					<Button
						variant="default"
						size="sm"
						rightSection={<ChevronRight size={17} />}
						disabled={offset + pageSize >= total || memories.isFetching}
						onClick={() => turnPage(offset + pageSize)}
					>
						Next
					</Button>
				</Group>
			</nav>
		)
	}
	return (
		<div className="memory-workbench">
			<Group justify="space-between" wrap="nowrap" gap="xs" className="memory-toolbar">
				<Group gap="xs" wrap="nowrap">
					<Title order={2}>Memories</Title>
					{stats.data && (
						<Badge color="gray" variant="light">
							{stats.data.totalMemories}
						</Badge>
					)}
				</Group>
				<Button size="sm" leftSection={<Plus size={17} />} onClick={() => open(null)}>
					New memory
				</Button>
			</Group>
			<Tabs
				value={tab}
				onChange={(next) => {
					if (tab === "browse") listPosition.current = list.current?.scrollTop ?? 0
					setTab(next)
					if (next === "browse")
						requestAnimationFrame(() => {
							if (list.current) list.current.scrollTop = listPosition.current
						})
				}}
				className="memory-tabs"
				keepMounted
			>
				<Tabs.List grow>
					<Tabs.Tab value="browse" leftSection={<Library size={16} />}>
						Browse
					</Tabs.Tab>
					<Tabs.Tab value="recall" leftSection={<FlaskConical size={16} />}>
						Test recall
					</Tabs.Tab>
				</Tabs.List>
				<Tabs.Panel value="browse" className="memory-browse">
					<form
						className="memory-search"
						onSubmit={(event) => {
							event.preventDefault()
							applySearch()
						}}
					>
						<TextInput
							aria-label="Search memories"
							enterKeyHint="search"
							placeholder="Find a memory…"
							leftSection={<Search size={17} />}
							value={search.query}
							onChange={(event) => setSearch({ ...search, query: event.currentTarget.value })}
							rightSection={
								search.query && (
									<ActionIcon
										aria-label="Clear search"
										onClick={() => {
											const cleared = { ...search, query: "" }
											setSearch(cleared)
											setSubmitted({ ...submitted, query: "" })
											setOffset(0)
										}}
									>
										<X size={16} />
									</ActionIcon>
								)
							}
						/>
						<Button size="sm" type="submit" variant="light" loading={memories.isFetching}>
							Search
						</Button>
						<ActionIcon
							size={44}
							variant={filtered ? "filled" : "light"}
							aria-label={filtered ? `Filters (${filtered} active)` : "Filters"}
							onClick={() => setFiltersOpen(true)}
						>
							<SlidersHorizontal size={19} />
						</ActionIcon>
					</form>
					<Group justify="space-between" wrap="nowrap" gap="xs" className="memory-list-summary">
						<Text size="sm" c="dimmed" role="status">
							{notice ||
								`${total} ${total === 1 ? "memory" : "memories"}${submitted.query || filtered ? " found" : ""}`}
						</Text>
						<Group gap={4} wrap="nowrap">
							{notice && createdId && (
								<Button
									size="sm"
									variant="subtle"
									aria-label="Open created memory"
									onClick={() => open(createdId, [createdId])}
								>
									Open
								</Button>
							)}
							<ActionIcon
								size={40}
								aria-label="Refresh memories"
								onClick={() => void refresh()}
								loading={memories.isFetching}
							>
								<RefreshCw size={17} />
							</ActionIcon>
						</Group>
					</Group>
					{pagination("top")}
					<div className="memory-browse-scroll" ref={list} aria-busy={memories.isFetching}>
						{memories.isLoading ? (
							<LoadingPane label="Loading memories" />
						) : memories.isError ? (
							<ErrorPane error={memories.error} onRetry={() => void memories.refetch()} />
						) : items.length ? (
							<div className="memory-rows">
								{items.map((memory) => (
									<MemoryRow key={memory.id} memory={memory} onOpen={() => open(memory.id)} />
								))}
							</div>
						) : (
							<div className="memory-empty">
								<Library size={30} />
								<Text fw={600}>
									{submitted.query || filtered ? "No memories match" : "A place for what matters"}
								</Text>
								<Text size="sm" c="dimmed">
									{submitted.query || filtered
										? "Try different words or clear your filters."
										: "Create a memory to start the collection."}
								</Text>
								{(submitted.query || filtered > 0) && (
									<Button
										variant="light"
										size="sm"
										onClick={() => {
											setSearch(emptySearch)
											setSubmitted(emptySearch)
											setOffset(0)
										}}
									>
										Clear search and filters
									</Button>
								)}
							</div>
						)}
					</div>
					{pagination("bottom")}
				</Tabs.Panel>
				<Tabs.Panel value="recall" className="memory-recall">
					<MemoryRecallTester active={tab === "recall"} onOpen={open} />
				</Tabs.Panel>
			</Tabs>
			<Modal
				opened={filtersOpen}
				onClose={() => setFiltersOpen(false)}
				title="Filter memories"
				size="sm"
				centered
			>
				<form
					onSubmit={(event) => {
						event.preventDefault()
						applySearch()
					}}
				>
					<Stack gap="sm">
						{(
							[
								["category", "Category"],
								["tag", "Tags (comma separated)"],
								["domain", "Domain"],
								["kind", "Record kind"],
								["metadataField", "Metadata field"],
								["metadataValue", "Metadata value"],
							] as const
						).map(([key, label]) => (
							<TextInput
								key={key}
								label={label}
								value={search[key]}
								onChange={(event) => setSearch({ ...search, [key]: event.currentTarget.value })}
							/>
						))}
						<Group justify="space-between">
							<Button
								size="sm"
								variant="subtle"
								onClick={() => setSearch({ ...emptySearch, query: search.query })}
							>
								Clear filters
							</Button>
							<Button size="sm" type="submit">
								Apply filters
							</Button>
						</Group>
					</Stack>
				</form>
			</Modal>
			{editor && (
				<MemoryEditor
					key={editor.id ?? "new"}
					id={editor.id}
					position={index >= 0 ? `${index + 1}/${editor.ids.length}` : undefined}
					previous={editor.ids[index - 1]}
					next={editor.ids[index + 1]}
					onClose={close}
					onNavigate={(id) => setEditor({ ...editor, id })}
					onSaved={async (id, created) => {
						setCreatedId(created ? id : null)
						setNotice(created ? "Memory created" : "Memory saved")
						await refresh()
					}}
					onDeleted={async (id) => {
						setNotice("Memory deleted")
						setCreatedId(null)
						queryClient.removeQueries({ queryKey: queryKeys.memory.detail(id) })
						const ids = editor.ids.filter((item) => item !== id)
						const next = ids[Math.min(index, ids.length - 1)]
						if (next) setEditor({ id: next, ids })
						else close()
						await refresh()
					}}
				/>
			)}
		</div>
	)
}
function MemoryRow({ memory, onOpen }: { memory: MemoryRecord; onOpen: () => void }) {
	const labels = [
		...new Set(
			Object.entries(memory.taxonomies ?? {})
				.filter(([key]) => ["people", "topics", "memory_type"].includes(key))
				.flatMap(([, values]) => values.flatMap((value) => (value.type === "text" ? [value.text] : []))),
		),
	]
	return (
		<button type="button" className="memory-row-button" onClick={onOpen}>
			{memory.title && (
				<Text fw={600} size="sm" className="memory-prose">
					{memory.title}
				</Text>
			)}
			<Text size="sm" className="memory-prose">
				{memory.content}
			</Text>
			{labels.length > 0 && (
				<Group gap={5}>
					{labels.slice(0, 2).map((label) => (
						<Badge key={label} color="gray" variant="light" size="sm" tt="none">
							{label}
						</Badge>
					))}
					{labels.length > 2 && (
						<Text size="sm" c="dimmed">
							+{labels.length - 2}
						</Text>
					)}
				</Group>
			)}
		</button>
	)
}
function buildFilters(input: typeof emptySearch) {
	const filters: Record<string, string | string[]> = {}
	if (input.category.trim()) filters.memory_type = input.category.trim()
	if (input.domain.trim()) filters.domain = input.domain.trim()
	if (input.kind.trim()) filters.kind = input.kind.trim()
	const tags = input.tag
		.split(",")
		.map((tag) => tag.trim())
		.filter(Boolean)
	if (tags.length) filters.tag = tags
	if (input.metadataField.trim() && input.metadataValue.trim())
		filters[input.metadataField.trim()] = input.metadataValue.trim()
	return filters
}

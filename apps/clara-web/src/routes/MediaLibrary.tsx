import {
	ActionIcon,
	Accordion,
	Badge,
	Button,
	Card,
	Group,
	Image,
	Modal,
	Pagination,
	Pill,
	Select,
	SimpleGrid,
	Stack,
	Text,
	TextInput,
	Textarea,
	TagsInput,
	Tooltip,
} from "@mantine/core"
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query"
import { useDebouncedValue } from "@mantine/hooks"
import {
	Copy,
	BookOpen,
	Download,
	File,
	FileText,
	Film,
	Images,
	Music2,
	Pencil,
	RefreshCw,
	Search,
	Trash2,
	Upload,
} from "lucide-react"
import { useRef, useState } from "react"
import { formatFileSize, type Asset, type MediaKind, type MediaLibraryOptions } from "@clara/shared"
import { clara } from "../client"
import { ErrorPane, LoadingPane, errorMessage } from "../components/DataState"
import { queryKeys } from "../query-keys"
import { ComicStripPlayer } from "../features/comic-strip/ComicStripPlayer"
import { COMIC_MIME } from "../features/comic-strip/manifest"

const PAGE_SIZE = 48
const kindOptions = [
	{ value: "all", label: "All types" },
	{ value: "image", label: "Images" },
	{ value: "audio", label: "Audio" },
	{ value: "video", label: "Video" },
	{ value: "other", label: "Other files" },
]
function mediaKind(asset: Asset): MediaKind {
	return asset.mimeType.startsWith("image/")
		? "image"
		: asset.mimeType.startsWith("audio/")
			? "audio"
			: asset.mimeType.startsWith("video/")
				? "video"
				: "other"
}
function MediaIcon({ asset, size = 36 }: { asset: Asset; size?: number }) {
	const Icon =
		asset.mimeType === COMIC_MIME
			? BookOpen
			: { image: Images, audio: Music2, video: Film, other: FileText }[mediaKind(asset)]
	return <Icon size={size} strokeWidth={1.5} />
}
function downloadUrl(asset: Asset) {
	return `${asset.url}?download=1`
}

export function MediaLibrary() {
	const queryClient = useQueryClient()
	const fileInputRef = useRef<HTMLInputElement>(null)
	const [notice, setNotice] = useState<{ text: string; error?: boolean } | null>(null)
	const [search, setSearch] = useState("")
	const [debouncedSearch] = useDebouncedValue(search, 200)
	const [kind, setKind] = useState<MediaKind | "all">("all")
	const [source, setSource] = useState<MediaLibraryOptions["source"]>("all")
	const [page, setPage] = useState(1)
	const [preview, setPreview] = useState<Asset | null>(null)
	const [editing, setEditing] = useState<Asset | null>(null)
	const [filename, setFilename] = useState("")
	const [description, setDescription] = useState("")
	const [people, setPeople] = useState<string[]>([])
	const [tags, setTags] = useState<string[]>([])
	const [tagDraft, setTagDraft] = useState("")
	const tagInputRef = useRef<HTMLInputElement>(null)
	const [deleting, setDeleting] = useState<Asset | null>(null)
	const [copiedId, setCopiedId] = useState<string | null>(null)
	const options = { search: debouncedSearch, kind, source, limit: PAGE_SIZE, offset: (page - 1) * PAGE_SIZE }
	const assetsQuery = useQuery({
		queryKey: [...queryKeys.assets, "library", options],
		queryFn: () => clara.media.list(options),
		refetchInterval: 30_000,
	})
	async function refresh() {
		await Promise.all([
			queryClient.invalidateQueries({ queryKey: queryKeys.assets }),
			queryClient.invalidateQueries({ queryKey: ["breathing-presets"] }),
			queryClient.invalidateQueries({ queryKey: queryKeys.settings }),
		])
	}
	const uploadMutation = useMutation({
		mutationFn: async (files: File[]) => {
			const saved: Asset[] = []
			const failures: string[] = []
			for (const [index, file] of files.entries()) {
				setNotice({ text: `Uploading ${index + 1} of ${files.length}: ${file.name}` })
				try {
					saved.push(await clara.assets.upload(file))
				} catch (error) {
					failures.push(`${file.name}: ${errorMessage(error)}`)
				}
			}
			return { saved, failures, total: files.length }
		},
		onSuccess: async ({ saved, failures, total }) => {
			setNotice({
				text: failures.length
					? `Uploaded ${saved.length} of ${total} files. Failed: ${failures.join("; ")}`
					: total === 1
						? `Uploaded ${saved[0].filename}`
						: `Uploaded ${saved.length} files.`,
				error: failures.length > 0,
			})
			if (saved.length) {
				setSearch("")
				setKind("all")
				setSource("all")
				setPage(1)
				await refresh()
			}
		},
		onError: (error) => setNotice({ text: errorMessage(error), error: true }),
	})
	const editMutation = useMutation({
		mutationFn: ({
			asset,
			name,
			description,
			people,
			tags,
		}: {
			asset: Asset
			name: string
			description: string
			people: string[]
			tags: string[]
		}) => clara.media.update(asset.id, { filename: name, description, people, tags }),
		onSuccess: async (asset) => {
			setEditing(null)
			setPreview((current) => (current?.id === asset.id ? asset : current))
			setNotice({ text: `Saved ${asset.filename}` })
			await refresh()
		},
	})
	const deleteMutation = useMutation({
		mutationFn: (asset: Asset) => clara.media.delete(asset.id),
		onSuccess: async (_result, asset) => {
			setDeleting(null)
			setPreview((current) => (current?.id === asset.id ? null : current))
			if (assetsQuery.data?.items.length === 1 && page > 1) setPage(page - 1)
			setNotice({ text: `Deleted ${asset.filename}` })
			await refresh()
		},
	})
	async function copyMarkdown(asset: Asset) {
		try {
			await navigator.clipboard.writeText(
				`${mediaKind(asset) === "image" ? "!" : ""}[${asset.filename.replaceAll("[", "_").replaceAll("]", "_")}](${asset.url})`,
			)
			setCopiedId(asset.id)
			window.setTimeout(() => setCopiedId((current) => (current === asset.id ? null : current)), 1500)
		} catch (error) {
			setNotice({ text: errorMessage(error), error: true })
		}
	}
	function edit(asset: Asset) {
		editMutation.reset()
		setEditing(asset)
		setFilename(asset.filename)
		setDescription(asset.description ?? "")
		setPeople(asset.people ?? [])
		setTags(asset.tags ?? [])
		setTagDraft("")
	}
	function remove(asset: Asset) {
		deleteMutation.reset()
		setDeleting(asset)
	}
	const result = assetsQuery.data
	return (
		<Stack gap="md" className="artifacts-workbench">
			<Group justify="space-between" align="center">
				<div>
					<Text size="sm" c="dimmed">
						{result
							? `${result.total} ${result.total === 1 ? "file" : "files"} · ${formatFileSize(result.sizeBytes)}`
							: "Clara’s saved media and files"}
					</Text>
					<Text size="xs" c="dimmed">
						Tool outputs, breathing presets, and uploaded files.
					</Text>
				</div>
				<Group gap="xs">
					<input
						ref={fileInputRef}
						type="file"
						multiple
						aria-label="Upload files"
						disabled={uploadMutation.isPending}
						className="hidden-input"
						onChange={(event) => {
							const files = Array.from(event.currentTarget.files ?? [])
							if (files.length) uploadMutation.mutate(files)
							event.currentTarget.value = ""
						}}
					/>
					<Button
						leftSection={<Upload size={15} />}
						onClick={() => fileInputRef.current?.click()}
						loading={uploadMutation.isPending}
						variant="light"
					>
						Upload files
					</Button>
					<Tooltip label="Refresh library">
						<ActionIcon
							aria-label="Refresh library"
							variant="light"
							loading={assetsQuery.isFetching}
							onClick={() => void assetsQuery.refetch()}
						>
							<RefreshCw size={16} />
						</ActionIcon>
					</Tooltip>
				</Group>
			</Group>
			<Group className="media-filters" align="end" gap="sm">
				<TextInput
					className="media-search"
					placeholder="Search names, descriptions, people, tags"
					aria-label="Search media"
					leftSection={<Search size={16} />}
					value={search}
					maxLength={255}
					onChange={(event) => {
						setSearch(event.currentTarget.value)
						setPage(1)
					}}
				/>
				<Select
					aria-label="Media type"
					data={kindOptions}
					value={kind}
					allowDeselect={false}
					onChange={(value) => {
						setKind(value as typeof kind)
						setPage(1)
					}}
				/>
				<Select
					aria-label="Media source"
					data={[
						{ value: "all", label: "All sources" },
						{ value: "generated", label: "Tool outputs" },
						{ value: "uploaded", label: "Uploaded" },
					]}
					value={source}
					allowDeselect={false}
					onChange={(value) => {
						setSource(value as typeof source)
						setPage(1)
					}}
				/>
			</Group>
			{notice && (
				<div
					role={notice.error ? "alert" : "status"}
					className={`status-banner${notice.error ? " error" : ""}`}
				>
					{notice.text}
				</div>
			)}
			{assetsQuery.isLoading ? (
				<LoadingPane label="Loading media library" />
			) : assetsQuery.isError ? (
				<ErrorPane error={assetsQuery.error} onRetry={() => void assetsQuery.refetch()} />
			) : !result?.items.length ? (
				<Card className="panel">
					<div className="empty-state">
						<Images size={32} />
						<Text fw={700}>
							{search || kind !== "all" || source !== "all"
								? "No matching files"
								: "Your media library is empty"}
						</Text>
						<Text c="dimmed" size="sm">
							{search || kind !== "all" || source !== "all"
								? "Try another search or filter."
								: "Files saved by Clara will appear here."}
						</Text>
					</div>
				</Card>
			) : (
				<>
					<SimpleGrid cols={{ base: 1, xs: 2, md: 3, lg: 4, xl: 5 }} spacing="md">
						{result.items.map((asset) => (
							<Card key={asset.id} className="panel artifact-card" p="sm">
								<Stack gap="sm">
									<button
										type="button"
										className={`artifact-preview media-preview-${mediaKind(asset)}`}
										aria-label={`Preview ${asset.filename}`}
										onClick={() => setPreview(asset)}
									>
										{mediaKind(asset) === "image" ? (
											<Image
												src={asset.url}
												alt={asset.filename}
												fit="cover"
												radius={7}
												loading="lazy"
											/>
										) : (
											<div className="artifact-file-icon">
												<MediaIcon asset={asset} />
												<Text size="xs" c="dimmed">
													{asset.mimeType === COMIC_MIME
														? "Comic strip"
														: mediaKind(asset) === "other"
															? "File"
															: mediaKind(asset)}
												</Text>
											</div>
										)}
									</button>
									<div className="min-w-0">
										<Text size="sm" fw={700} lineClamp={1} title={asset.filename}>
											{asset.filename}
										</Text>
										<Text size="xs" c="dimmed" lineClamp={1}>
											{formatFileSize(asset.sizeBytes)}
											{asset.width && asset.height ? ` · ${asset.width} × ${asset.height}` : ""}
										</Text>
									</div>
									<Group justify="space-between" gap={4} wrap="nowrap">
										<MediaOrigin asset={asset} />
										<Group gap={2} wrap="nowrap">
											<Tooltip label={copiedId === asset.id ? "Copied" : "Copy Markdown"}>
												<ActionIcon
													aria-label={`Copy link to ${asset.filename}`}
													size="sm"
													variant="subtle"
													onClick={() => void copyMarkdown(asset)}
												>
													<Copy size={14} />
												</ActionIcon>
											</Tooltip>
											<Tooltip label="Download">
												<ActionIcon
													aria-label={`Download ${asset.filename}`}
													size="sm"
													variant="subtle"
													component="a"
													href={downloadUrl(asset)}
												>
													<Download size={14} />
												</ActionIcon>
											</Tooltip>
											{!asset.readOnly && (
												<>
													<Tooltip label="Edit details">
														<ActionIcon
															aria-label={`Edit details for ${asset.filename}`}
															size="sm"
															variant="subtle"
															onClick={() => edit(asset)}
														>
															<Pencil size={14} />
														</ActionIcon>
													</Tooltip>
													<Tooltip label="Delete">
														<ActionIcon
															aria-label={`Delete ${asset.filename}`}
															size="sm"
															variant="subtle"
															color="red"
															onClick={() => remove(asset)}
														>
															<Trash2 size={14} />
														</ActionIcon>
													</Tooltip>
												</>
											)}
										</Group>
									</Group>
								</Stack>
							</Card>
						))}
					</SimpleGrid>
					{result.total > PAGE_SIZE && (
						<Group justify="center">
							<Pagination total={Math.ceil(result.total / PAGE_SIZE)} value={page} onChange={setPage} />
						</Group>
					)}
				</>
			)}
			<Modal
				closeButtonProps={{ "aria-label": "Close preview" }}
				opened={!!preview}
				onClose={() => setPreview(null)}
				title={preview?.filename}
				size={preview?.mimeType === COMIC_MIME ? "min(1100px, 96vw)" : "lg"}
				centered
			>
				{preview && (
					<Stack gap="md">
						{preview.origin && <MediaOrigin asset={preview} />}
						<MediaPreview asset={preview} />
						<Text size="xs" c="dimmed">
							{preview.mimeType} · {formatFileSize(preview.sizeBytes)}
							{preview.createdAt ? ` · ${new Date(preview.createdAt).toLocaleString()}` : ""}
						</Text>
						{preview.description && (
							<Text size="sm" style={{ whiteSpace: "pre-wrap" }}>
								{preview.description}
							</Text>
						)}
						{!!preview.people?.length && (
							<Group gap="xs">
								<Text size="xs" c="dimmed">
									People
								</Text>
								{preview.people.map((person) => (
									<Badge key={person} variant="light">
										{person}
									</Badge>
								))}
							</Group>
						)}
						{!!preview.tags?.length && (
							<Group gap="xs">
								<Text size="xs" c="dimmed">
									Tags
								</Text>
								{preview.tags.map((tag) => (
									<Badge key={tag} variant="outline">
										{tag}
									</Badge>
								))}
							</Group>
						)}
						<MediaPrompts key={preview.id} asset={preview} />
						<Group justify="space-between">
							<Button
								component="a"
								href={downloadUrl(preview)}
								leftSection={<Download size={16} />}
								variant="light"
							>
								Download
							</Button>
							{!preview.readOnly && (
								<Group gap="xs">
									<Button
										variant="subtle"
										leftSection={<Pencil size={15} />}
										onClick={() => edit(preview)}
									>
										Edit details
									</Button>
									<Button
										variant="subtle"
										color="red"
										leftSection={<Trash2 size={15} />}
										onClick={() => remove(preview)}
									>
										Delete
									</Button>
								</Group>
							)}
						</Group>
					</Stack>
				)}
			</Modal>
			<Modal
				closeButtonProps={{ "aria-label": "Close edit dialog" }}
				opened={!!editing}
				onClose={() => {
					if (!editMutation.isPending) setEditing(null)
				}}
				title="Edit file details"
				centered
			>
				<form
					onSubmit={(event) => {
						event.preventDefault()
						if (editing)
							editMutation.mutate({
								asset: editing,
								name: filename,
								description,
								people,
								tags: [...new Set([...tags, ...(tagDraft.trim() ? [tagDraft.trim()] : [])])],
							})
					}}
				>
					<Stack>
						<TextInput
							label="Filename"
							aria-label="Filename"
							value={filename}
							onChange={(event) => setFilename(event.currentTarget.value)}
							autoFocus
							required
						/>
						<Textarea
							label="Description"
							value={description}
							onChange={(event) => setDescription(event.currentTarget.value)}
							autosize
							minRows={4}
							maxRows={12}
						/>
						<TagsInput
							label="People"
							description="Type a person or character name and press Enter."
							value={people}
							onChange={setPeople}
							splitChars={[]}
						/>
						<TagsInput
							label="Tags"
							description="Click a tag to edit it. Type a new tag and press Enter, or save directly."
							ref={tagInputRef}
							value={tags}
							onChange={setTags}
							searchValue={tagDraft}
							onSearchChange={setTagDraft}
							acceptValueOnBlur={false}
							renderPill={({ value, onRemove }) => (
								<Pill
									withRemoveButton
									onRemove={onRemove}
									removeButtonProps={{
										"aria-label": `Remove tag ${value}`,
										"aria-hidden": false,
										tabIndex: 0,
									}}
								>
									<button
										type="button"
										aria-label={`Edit tag ${value}`}
										style={{
											border: 0,
											padding: 0,
											background: "transparent",
											color: "inherit",
											font: "inherit",
											cursor: "pointer",
										}}
										onMouseDown={(event) => event.preventDefault()}
										onClick={() => {
											setTags([
												...new Set([
													...tags.filter((tag) => tag !== value),
													...(tagDraft.trim() ? [tagDraft.trim()] : []),
												]),
											])
											setTagDraft(value ?? "")
											tagInputRef.current?.focus()
										}}
									>
										{value}
									</button>
								</Pill>
							)}
							splitChars={[]}
						/>
						<Text size="xs" c="dimmed">
							Existing chat links and file contents stay the same.
						</Text>
						{editMutation.isError && (
							<Text c="red" size="sm" role="alert">
								{errorMessage(editMutation.error)}
							</Text>
						)}
						<Group justify="end">
							<Button
								variant="default"
								disabled={editMutation.isPending}
								onClick={() => setEditing(null)}
							>
								Cancel
							</Button>
							<Button type="submit" loading={editMutation.isPending} disabled={!filename.trim()}>
								Save details
							</Button>
						</Group>
					</Stack>
				</form>
			</Modal>
			<Modal
				closeButtonProps={{ "aria-label": "Close delete dialog" }}
				opened={!!deleting}
				onClose={() => {
					if (!deleteMutation.isPending) setDeleting(null)
				}}
				title="Delete file?"
				centered
			>
				<Stack>
					<Text size="sm">
						Delete <strong>{deleting?.filename}</strong>? This removes the saved file. Chat links to it will
						no longer work.
					</Text>
					{deleting?.source === "breathing" && (
						<Text size="sm" c="dimmed">
							This also removes the breathing preset and clears it if selected as the default.
						</Text>
					)}
					{deleteMutation.isError && (
						<Text size="sm" c="red" role="alert">
							{errorMessage(deleteMutation.error)}
						</Text>
					)}
					<Group justify="end">
						<Button variant="default" disabled={deleteMutation.isPending} onClick={() => setDeleting(null)}>
							Cancel
						</Button>
						<Button
							color="red"
							loading={deleteMutation.isPending}
							onClick={() => {
								if (deleting) deleteMutation.mutate(deleting)
							}}
						>
							Delete file
						</Button>
					</Group>
				</Stack>
			</Modal>
		</Stack>
	)
}

function MediaOrigin({ asset }: { asset: Asset }) {
	return (
		<Badge size="xs" variant="light" color={asset.origin ? "violet" : undefined}>
			{asset.origin === "clara-subconscious"
				? "Clara · subconscious"
				: asset.source === "tool"
					? "tool output"
					: (asset.source ?? "file")}
		</Badge>
	)
}

function MediaPrompts({ asset }: { asset: Asset }) {
	const details = useQuery({
		queryKey: [...queryKeys.assets, "details", asset.id],
		queryFn: () => clara.media.details(asset.id),
	})
	if (details.isLoading) return <LoadingPane label="Loading generation prompt" />
	if (details.isError) return <ErrorPane error={details.error} onRetry={() => void details.refetch()} />
	const requested = details.data?.requestedPrompt
	const submitted = details.data?.generationPrompt
	if (!requested && !submitted) return null
	const textStyle = { whiteSpace: "pre-wrap" as const, overflowWrap: "anywhere" as const }
	return (
		<Stack gap="xs">
			<Text size="sm" fw={600}>
				Clara’s prompt
			</Text>
			<Text size="sm" style={textStyle}>
				{requested ?? submitted}
			</Text>
			{requested && submitted && requested !== submitted && (
				<Accordion variant="contained">
					<Accordion.Item value="submitted-prompt">
						<Accordion.Control>Prompt sent to generator</Accordion.Control>
						<Accordion.Panel>
							<Text size="sm" style={textStyle}>
								{submitted}
							</Text>
						</Accordion.Panel>
					</Accordion.Item>
				</Accordion>
			)}
		</Stack>
	)
}

function MediaPreview({ asset }: { asset: Asset }) {
	const isComic = asset.mimeType === COMIC_MIME
	const isText = /^(text\/|application\/(?:json|[^;]*\+json|xml|[^;]*\+xml))/i.test(asset.mimeType)
	const textQuery = useQuery({
		queryKey: [...queryKeys.assets, "preview", asset.id],
		queryFn: () => clara.media.preview(asset.id),
		enabled: isText && !isComic,
	})
	const kind = mediaKind(asset)
	if (isComic) return <ComicStripPlayer key={asset.id} assetId={asset.id} title={asset.filename} />
	if (kind === "image")
		return <Image src={asset.url} alt={asset.filename} fit="contain" className="media-full-image" />
	if (kind === "audio")
		return (
			<div className="media-audio-preview">
				<MediaIcon asset={asset} size={48} />
				<audio key={asset.id} src={asset.url} controls preload="metadata">
					Your browser cannot play this audio. Download the file to listen.
				</audio>
			</div>
		)
	if (kind === "video")
		return (
			<video key={asset.id} className="media-video-preview" src={asset.url} controls preload="metadata">
				Your browser cannot play this video. Download the file to watch.
			</video>
		)
	if (isText)
		return textQuery.isLoading ? (
			<LoadingPane label="Loading preview" />
		) : textQuery.isError ? (
			<ErrorPane error={textQuery.error} onRetry={() => void textQuery.refetch()} />
		) : (
			<div>
				<pre className="media-text-preview">{textQuery.data?.text}</pre>
				{textQuery.data?.truncated && (
					<Text size="xs" c="dimmed">
						Showing the first 64 KB. Download for the complete file.
					</Text>
				)}
			</div>
		)
	return (
		<div className="empty-state">
			<File size={36} />
			<Text size="sm" c="dimmed">
				Download this file to open it in a compatible app.
			</Text>
		</div>
	)
}

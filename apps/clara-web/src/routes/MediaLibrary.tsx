import {
	ActionIcon,
	Button,
	Card,
	Checkbox,
	Group,
	Image,
	Modal,
	Pagination,
	Select,
	SimpleGrid,
	Stack,
	Text,
	TextInput,
	Tooltip,
} from "@mantine/core"
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query"
import { useDebouncedValue } from "@mantine/hooks"
import {
	Copy,
	Download,
	Images,
	Pencil,
	RefreshCw,
	Search,
	Trash2,
	Upload,
	ImagePlus,
	WandSparkles,
} from "lucide-react"
import { useCallback, useRef, useState } from "react"
import { ClaraApiError, formatFileSize, type Asset, type MediaKind, type MediaLibraryOptions } from "@clara/shared"
import { clara } from "../client"
import { ErrorPane, LoadingPane, errorMessage } from "../components/DataState"
import { queryKeys } from "../query-keys"
import { MediaCreateDialog, mediaGenerationsKey } from "../features/media/MediaCreateDialog"
import { RegenerateMediaButton } from "../features/media/RegenerateMediaButton"
import { MediaGenerations } from "../features/media/MediaGenerations"
import {
	MediaAssetDialogs,
	MediaIcon,
	MediaOrigin,
	mediaKind,
	downloadUrl,
	type MediaSelection,
} from "../features/media/MediaAssetDialogs"

const PAGE_SIZE = 48
const kindOptions = [
	{ value: "all", label: "All types" },
	{ value: "image", label: "Images" },
	{ value: "audio", label: "Audio" },
	{ value: "video", label: "Video" },
	{ value: "other", label: "Other files" },
]
export function MediaLibrary() {
	const queryClient = useQueryClient()
	const fileInputRef = useRef<HTMLInputElement>(null)
	const [notice, setNotice] = useState<{ text: string; error?: boolean } | null>(null)
	const [search, setSearch] = useState("")
	const [debouncedSearch] = useDebouncedValue(search, 200)
	const [kind, setKind] = useState<MediaKind | "all">("all")
	const [nsfw, setNsfw] = useState("all")
	const [source, setSource] = useState<MediaLibraryOptions["source"]>("all")
	const [page, setPage] = useState(1)
	const [selection, setSelection] = useState<MediaSelection | null>(null)
	const [selected, setSelected] = useState<Record<string, string>>({})
	const [confirmDelete, setConfirmDelete] = useState(false)
	const [deleteProgress, setDeleteProgress] = useState(0)
	const [createOpen, setCreateOpen] = useState(false)
	const [createDialogKey, setCreateDialogKey] = useState(0)
	const [createReference, setCreateReference] = useState<Asset | undefined>()
	const [copiedId, setCopiedId] = useState<string | null>(null)
	const options = {
		search: debouncedSearch,
		kind,
		source,
		nsfw: nsfw === "all" ? undefined : nsfw === "true",
		limit: PAGE_SIZE,
		offset: (page - 1) * PAGE_SIZE,
	}
	const assetsQuery = useQuery({
		queryKey: [...queryKeys.assets, "library", options],
		queryFn: () => clara.media.list(options),
		refetchInterval: 30_000,
	})
	const refresh = useCallback(async () => {
		await Promise.all([
			queryClient.invalidateQueries({ queryKey: queryKeys.assets }),
			queryClient.invalidateQueries({ queryKey: ["breathing-presets"] }),
			queryClient.invalidateQueries({ queryKey: queryKeys.settings }),
		])
	}, [queryClient])
	const creationComplete = useCallback(() => {
		void refresh()
		setNotice(null)
	}, [refresh])
	const bulkDelete = useMutation({
		mutationFn: async (files: [string, string][]) => {
			const failures: { id: string; name: string; error: string }[] = []
			setDeleteProgress(0)
			for (const [index, [id, name]] of files.entries()) {
				try {
					await clara.media.delete(id)
				} catch (error) {
					// A lost acknowledgement may leave a successfully removed file selected.
					if (!(error instanceof ClaraApiError && error.status === 404))
						failures.push({ id, name, error: errorMessage(error) })
				}
				setDeleteProgress(index + 1)
			}
			return { failures, deleted: files.length - failures.length, total: files.length }
		},
		onSuccess: async ({ failures, deleted, total }) => {
			setSelected(Object.fromEntries(failures.map(({ id, name }) => [id, name])))
			setConfirmDelete(false)
			setNotice({
				text: failures.length
					? `Deleted ${deleted} of ${total} files. Failed: ${failures.map(({ name, error }) => `${name}: ${error}`).join("; ")}`
					: `Deleted ${deleted} files.`,
				error: failures.length > 0,
			})
			if (deleted) setPage(1)
			await refresh()
		},
		onError: (error) => setNotice({ text: errorMessage(error), error: true }),
	})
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

	const result = assetsQuery.data
	const selectedCount = Object.keys(selected).length
	const pageSelected = !!result?.items.length && result.items.every((asset) => asset.id in selected)
	const selectionBusy = assetsQuery.isFetching || search !== debouncedSearch || bulkDelete.isPending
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
				<Group gap="xs" className="media-library-actions">
					<Button
						leftSection={<ImagePlus size={16} />}
						onClick={() => {
							setCreateReference(undefined)
							setCreateOpen(true)
						}}
					>
						Create media
					</Button>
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
			<MediaGenerations onOpen={(id) => setSelection({ id, action: "preview" })} onComplete={creationComplete} />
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
						setSelected({})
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
						setSelected({})
						setPage(1)
					}}
				/>
				<Select
					aria-label="NSFW filter"
					value={nsfw}
					allowDeselect={false}
					data={[
						{ value: "all", label: "All content" },
						{ value: "false", label: "Non-NSFW" },
						{ value: "true", label: "NSFW" },
					]}
					onChange={(value) => {
						setNsfw(value ?? "all")
						setSelected({})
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
						setSelected({})
						setPage(1)
					}}
				/>
			</Group>
			{(!!result?.items.length || selectedCount > 0) && (
				<Group gap="sm">
					<Checkbox
						label="Select this page"
						checked={pageSelected}
						indeterminate={!pageSelected && !!result?.items.some((asset) => asset.id in selected)}
						disabled={selectionBusy}
						onChange={() =>
							setSelected((current) => {
								const next = { ...current }
								for (const asset of result?.items ?? []) {
									if (pageSelected) delete next[asset.id]
									else next[asset.id] = asset.filename
								}
								return next
							})
						}
					/>
					{selectedCount > 0 && (
						<>
							<Text size="sm" role="status">
								{selectedCount} selected
							</Text>
							<Button
								variant="light"
								color="red"
								leftSection={<Trash2 size={15} />}
								onClick={() => setConfirmDelete(true)}
							>
								Delete selected
							</Button>
							<Button variant="subtle" onClick={() => setSelected({})}>
								Clear selection
							</Button>
						</>
					)}
				</Group>
			)}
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
							{search || kind !== "all" || source !== "all" || nsfw !== "all"
								? "No matching files"
								: "Your media library is empty"}
						</Text>
						<Text c="dimmed" size="sm">
							{search || kind !== "all" || source !== "all" || nsfw !== "all"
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
										data-nsfw={asset.nsfw === true || undefined}
										aria-label={`Preview ${asset.filename}`}
										onClick={() => setSelection({ id: asset.id, asset, action: "preview" })}
									>
										{mediaKind(asset) === "image" ? (
											<Image
												src={asset.url}
												className={asset.nsfw ? "nsfw-blurred" : undefined}
												alt={asset.filename}
												fit="cover"
												radius={7}
												loading="lazy"
											/>
										) : (
											<div className="artifact-file-icon">
												<MediaIcon asset={asset} />
												<Text size="xs" c="dimmed">
													{mediaKind(asset) === "other" ? "File" : mediaKind(asset)}
												</Text>
											</div>
										)}
									</button>
									<Group justify="space-between" wrap="nowrap">
										<Text size="xs" c="dimmed" lineClamp={1}>
											{formatFileSize(asset.sizeBytes)}
											{asset.width && asset.height ? ` · ${asset.width} × ${asset.height}` : ""}
										</Text>
										<Checkbox
											aria-label={`Select ${asset.filename}`}
											checked={asset.id in selected}
											disabled={selectionBusy}
											onChange={() =>
												setSelected((current) => {
													const next = { ...current }
													if (asset.id in next) delete next[asset.id]
													else next[asset.id] = asset.filename
													return next
												})
											}
										/>
									</Group>
									<Group justify="space-between" gap={4} wrap="nowrap">
										<MediaOrigin asset={asset} />
										<Group gap={2} wrap="nowrap">
											<RegenerateMediaButton asset={asset} compact />
											{asset.mimeType.startsWith("image/") && (
												<Tooltip label="Create video from this image">
													<ActionIcon
														variant="subtle"
														aria-label={`Create video from ${asset.filename}`}
														onClick={() => {
															setCreateReference(asset)
															setCreateDialogKey((key) => key + 1)
															setCreateOpen(true)
														}}
													>
														<WandSparkles size={14} />
													</ActionIcon>
												</Tooltip>
											)}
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
													component={asset.nsfw ? "button" : "a"}
													disabled={asset.nsfw === true}
													href={asset.nsfw ? undefined : downloadUrl(asset)}
												>
													<Download size={14} />
												</ActionIcon>
											</Tooltip>
											<Tooltip label="Edit details">
												<ActionIcon
													aria-label={`Edit details for ${asset.filename}`}
													size="sm"
													variant="subtle"
													onClick={() =>
														setSelection({ id: asset.id, asset, action: "edit" })
													}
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
													onClick={() =>
														setSelection({ id: asset.id, asset, action: "delete" })
													}
												>
													<Trash2 size={14} />
												</ActionIcon>
											</Tooltip>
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
			<MediaCreateDialog
				key={`${createReference?.id ?? "new"}:${createDialogKey}`}
				opened={createOpen}
				reference={createReference}
				onClose={() => setCreateOpen(false)}
				onCreated={(job) => {
					queryClient.setQueryData<{ jobs: import("@clara/shared").MediaGenerationJob[] }>(
						mediaGenerationsKey,
						(old) => ({ jobs: [job, ...(old?.jobs ?? []).filter((j) => j.id !== job.id)] }),
					)
					void queryClient.invalidateQueries({ queryKey: mediaGenerationsKey })
					setNotice({
						text: job.status === "succeeded" ? "Media created." : "Creation queued. You can keep browsing.",
					})
					if (job.status === "succeeded") void refresh()
				}}
			/>
			{selection && (
				<MediaAssetDialogs
					selection={selection}
					onClose={() => setSelection(null)}
					onSaved={(asset) => setNotice({ text: `Saved ${asset.filename}` })}
					onDeleted={(asset) => {
						setSelected((current) => {
							const next = { ...current }
							delete next[asset.id]
							return next
						})
						if (assetsQuery.data?.items.length === 1 && page > 1) setPage(page - 1)
						setNotice({ text: `Deleted ${asset.filename}` })
					}}
				/>
			)}
			<Modal
				opened={confirmDelete}
				onClose={() => {
					if (!bulkDelete.isPending) setConfirmDelete(false)
				}}
				title="Delete selected files?"
				centered
			>
				<Stack>
					<Text size="sm">
						Delete {selectedCount} selected files? This removes the saved files. Chat links to them will no
						longer work.
					</Text>
					<Text size="xs" c="dimmed" style={{ overflowWrap: "anywhere", maxHeight: 160, overflowY: "auto" }}>
						{Object.values(selected).join(", ")}
					</Text>
					{bulkDelete.isPending && (
						<Text size="sm" role="status">
							Deleting files: {deleteProgress} / {selectedCount}
						</Text>
					)}
					<Group justify="end">
						<Button
							variant="default"
							disabled={bulkDelete.isPending}
							onClick={() => setConfirmDelete(false)}
						>
							Cancel
						</Button>
						<Button
							color="red"
							loading={bulkDelete.isPending}
							disabled={!selectedCount}
							onClick={() => bulkDelete.mutate(Object.entries(selected))}
						>
							Delete {selectedCount} files
						</Button>
					</Group>
				</Stack>
			</Modal>
		</Stack>
	)
}

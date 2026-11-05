import { RegenerateMediaButton } from "./RegenerateMediaButton"
import { SPEECH_RECIPE_MIME } from "@clara/shared/speech"
import { SpeechPlayer } from "../chat/messages/SpeechPlayer"
import {
	Accordion,
	Badge,
	Button,
	Group,
	Image,
	Modal,
	Pill,
	Stack,
	Switch,
	Text,
	TextInput,
	Textarea,
	TagsInput,
} from "@mantine/core"
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query"
import { Download, Eye, File, FileText, Film, Images, Monitor, Music2, Pencil, Trash2 } from "lucide-react"
import { useRef, useState } from "react"
import { formatFileSize, type Asset, type MediaKind } from "@clara/shared"
import { clara } from "@/client"
import { ErrorPane, LoadingPane, errorMessage } from "@/components/DataState"
import { queryKeys } from "@/query-keys"

export type MediaAction = "preview" | "edit" | "delete"
export interface MediaSelection {
	id: string
	asset?: Asset
	action: MediaAction
}
interface DialogProps {
	selection: MediaSelection
	onClose: () => void
	onSaved?: (asset: Asset) => void
	onDeleted?: (asset: Asset) => void
}

/** Shared by the library and chat; resolve chat references through the authorized media API. */
export function MediaAssetDialogs(props: DialogProps) {
	const { selection, onClose } = props
	const details = useQuery({
		queryKey: [...queryKeys.assets, "details", selection.id],
		queryFn: () => clara.media.details(selection.id),
		enabled: !selection.asset,
		staleTime: 30_000,
		retry: false,
	})
	const asset = selection.asset ?? details.data
	if (!asset)
		return (
			<Modal
				onClick={(event) => event.stopPropagation()}
				opened
				onClose={onClose}
				title="Media preview"
				closeButtonProps={{ "aria-label": "Close preview" }}
				centered
			>
				{details.isError ? (
					<ErrorPane error={details.error} onRetry={() => void details.refetch()} />
				) : (
					<LoadingPane label="Loading media details" />
				)}
			</Modal>
		)
	return (
		<AssetDialogs
			key={`${asset.id}:${selection.action}`}
			{...props}
			asset={asset}
			initialAction={selection.action}
		/>
	)
}

function AssetDialogs({
	asset,
	initialAction,
	onClose,
	onSaved,
	onDeleted,
}: DialogProps & { asset: Asset; initialAction: MediaAction }) {
	const queryClient = useQueryClient()
	const [revealed, setRevealed] = useState(false)
	const [preview, setPreview] = useState<Asset | null>(initialAction === "preview" ? asset : null)
	const concealed = preview?.nsfw === true && !revealed
	const [editing, setEditing] = useState<Asset | null>(initialAction === "edit" ? asset : null)
	const [filename, setFilename] = useState(asset.filename)
	const [description, setDescription] = useState(asset.description ?? "")
	const [people, setPeople] = useState<string[]>(asset.people ?? [])
	const [nsfw, setNsfw] = useState(asset.nsfw ?? false)
	const [tags, setTags] = useState<string[]>(asset.tags ?? [])
	const [tagDraft, setTagDraft] = useState("")
	const tagInputRef = useRef<HTMLInputElement>(null)
	const [deleting, setDeleting] = useState<Asset | null>(initialAction === "delete" ? asset : null)
	async function refresh() {
		await Promise.all([
			queryClient.invalidateQueries({ queryKey: queryKeys.assets }),
			queryClient.invalidateQueries({ queryKey: ["breathing-presets"] }),
			queryClient.invalidateQueries({ queryKey: queryKeys.settings }),
		])
	}
	const editMutation = useMutation({
		mutationFn: ({
			asset,
			name,
			description,
			people,
			tags,
			nsfw,
		}: {
			asset: Asset
			name: string
			description: string
			people: string[]
			tags: string[]
			nsfw: boolean
		}) => clara.media.update(asset.id, { filename: name, description, people, tags, nsfw }),
		onSuccess: async (asset) => {
			setRevealed(false)
			closeEditing()
			setPreview((current) => (current?.id === asset.id ? asset : current))
			onSaved?.(asset)
			await refresh()
		},
	})
	const nsfwMutation = useMutation({
		onMutate: ({ nsfw }: { id: string; nsfw: boolean }) => {
			const previous = preview
			if (nsfw) setRevealed(false)
			setPreview((current) => (current ? { ...current, nsfw } : null))
			return previous
		},
		onError: (_error, _variables, previous) => setPreview(previous ?? null),
		mutationFn: ({ id, nsfw }: { id: string; nsfw: boolean }) => clara.media.update(id, { nsfw }),
		onSuccess: async (updated) => {
			setPreview((current) => (current?.id === updated.id ? updated : current))
			onSaved?.(updated)
			await refresh()
		},
	})
	const deleteMutation = useMutation({
		mutationFn: (asset: Asset) => clara.media.delete(asset.id),
		onSuccess: async (_result, asset) => {
			setDeleting(null)
			setPreview((current) => (current?.id === asset.id ? null : current))
			onDeleted?.(asset)
			onClose()
			await refresh()
		},
	})
	const displayMutation = useMutation({
		mutationFn: (id: string) => clara.media.showOnDisplay(id),
	})
	function edit(asset: Asset) {
		editMutation.reset()
		setEditing(asset)
		setFilename(asset.filename)
		setDescription(asset.description ?? "")
		setPeople(asset.people ?? [])
		setTags(asset.tags ?? [])
		setNsfw(asset.nsfw ?? false)
		setTagDraft("")
	}
	function remove(asset: Asset) {
		deleteMutation.reset()
		setDeleting(asset)
	}
	function closeEditing() {
		setEditing(null)
		if (!preview) onClose()
	}
	function closeDeleting() {
		setDeleting(null)
		if (!preview) onClose()
	}

	return (
		<>
			<Modal
				onClick={(event) => event.stopPropagation()}
				closeButtonProps={{ "aria-label": "Close preview" }}
				opened={!!preview}
				onClose={onClose}
				title={preview?.filename}
				size="lg"
				centered
			>
				{preview && (
					<Stack gap="md">
						{preview.origin && <MediaOrigin asset={preview} />}
						{concealed ? (
							<div className="nsfw-preview">
								{mediaKind(preview) === "image" ? (
									<Image
										src={preview.url}
										alt=""
										aria-hidden="true"
										fit="contain"
										className="media-full-image nsfw-blurred"
									/>
								) : (
									<div className="nsfw-placeholder">
										<MediaIcon asset={preview} size={64} />
									</div>
								)}
								<div className="nsfw-reveal-overlay">
									<Button
										leftSection={<Eye size={16} />}
										aria-label="Reveal NSFW media"
										onClick={() => setRevealed(true)}
									>
										Reveal
									</Button>
								</div>
							</div>
						) : (
							<MediaPreview asset={preview} />
						)}
						{["image", "video"].includes(mediaKind(preview)) && (
							<Switch
								label="NSFW"
								checked={preview.nsfw ?? false}
								disabled={nsfwMutation.isPending}
								onChange={(event) =>
									nsfwMutation.mutate({ id: preview.id, nsfw: event.currentTarget.checked })
								}
							/>
						)}
						{nsfwMutation.isError && (
							<Text role="alert" c="red" size="sm">
								{errorMessage(nsfwMutation.error)}
							</Text>
						)}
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
						<MediaGenerationDetails key={preview.id} asset={preview} />
						{displayMutation.isError && (
							<Text role="alert" c="red" size="sm">
								{errorMessage(displayMutation.error)}
							</Text>
						)}
						{displayMutation.isSuccess && (
							<Text role="status" c="green" size="sm">
								Shown on display.
							</Text>
						)}
						<Group justify="space-between">
							<Group gap="xs">
								<RegenerateMediaButton asset={preview} />
								<Button
									component={concealed ? "button" : "a"}
									disabled={concealed}
									href={concealed ? undefined : downloadUrl(preview)}
									leftSection={<Download size={16} />}
									variant="light"
								>
									Download
								</Button>
								{["image", "video"].includes(mediaKind(preview)) && (
									<Button
										variant="light"
										leftSection={<Monitor size={16} />}
										disabled={concealed || nsfwMutation.isPending || displayMutation.isPending}
										loading={displayMutation.isPending}
										onClick={() => displayMutation.mutate(preview.id)}
									>
										Show on display
									</Button>
								)}
							</Group>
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
						</Group>
					</Stack>
				)}
			</Modal>
			<Modal
				onClick={(event) => event.stopPropagation()}
				closeButtonProps={{ "aria-label": "Close edit dialog" }}
				opened={!!editing}
				onClose={() => {
					if (!editMutation.isPending) closeEditing()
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
								nsfw,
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
						{editing && ["image", "video"].includes(mediaKind(editing)) && (
							<Switch
								label="NSFW"
								checked={nsfw}
								onChange={(event) => setNsfw(event.currentTarget.checked)}
							/>
						)}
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
							<Button variant="default" disabled={editMutation.isPending} onClick={closeEditing}>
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
				onClick={(event) => event.stopPropagation()}
				closeButtonProps={{ "aria-label": "Close delete dialog" }}
				opened={!!deleting}
				onClose={() => {
					if (!deleteMutation.isPending) closeDeleting()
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
						<Button variant="default" disabled={deleteMutation.isPending} onClick={closeDeleting}>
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
		</>
	)
}

export function mediaKind(asset: Asset): MediaKind {
	return asset.mimeType.startsWith("image/")
		? "image"
		: asset.mimeType.startsWith("audio/")
			? "audio"
			: asset.mimeType.startsWith("video/")
				? "video"
				: "other"
}
export function MediaIcon({ asset, size = 36 }: { asset: Asset; size?: number }) {
	const Icon = { image: Images, audio: Music2, video: Film, other: FileText }[mediaKind(asset)]
	return <Icon size={size} strokeWidth={1.5} />
}
export function downloadUrl(asset: Asset) {
	return `${asset.url}?download=1`
}

export function MediaOrigin({ asset }: { asset: Asset }) {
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

function MediaGenerationDetails({ asset }: { asset: Asset }) {
	const details = useQuery({
		queryKey: [...queryKeys.assets, "details", asset.id],
		queryFn: () => clara.media.details(asset.id),
		staleTime: 30_000,
	})
	if (details.isLoading) return <LoadingPane label="Loading generation details" />
	if (details.isError) return <ErrorPane error={details.error} onRetry={() => void details.refetch()} />
	const requested = details.data?.requestedPrompt
	const submitted = details.data?.generationPrompt
	const adapters = details.data?.adapters
	if (!requested && !submitted && !adapters && mediaKind(asset) !== "image") return null
	const textStyle = { whiteSpace: "pre-wrap" as const, overflowWrap: "anywhere" as const }
	return (
		<Stack gap="xs">
			{mediaKind(asset) === "image" && (
				<Stack gap={4}>
					<Text size="sm" fw={600}>
						Adapters
					</Text>
					{adapters?.length ? (
						adapters.map((adapter, index) => (
							<div key={index}>
								<Text size="sm">{adapter.name}</Text>
								<Text size="xs" c="dimmed" style={textStyle}>
									{[
										adapter.id ?? adapter.filename,
										adapter.strength === undefined ? null : `Strength ${adapter.strength}`,
									]
										.filter(Boolean)
										.join(" · ")}
								</Text>
							</div>
						))
					) : (
						<Text size="sm" c="dimmed">
							{adapters
								? "No adapters were enabled."
								: "Adapter information was not saved for this image."}
						</Text>
					)}
				</Stack>
			)}
			{(requested ?? submitted) && (
				<>
					<Text size="sm" fw={600}>
						Clara’s prompt
					</Text>
					<Text size="sm" style={textStyle}>
						{requested ?? submitted}
					</Text>
				</>
			)}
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
	const isText = /^(text\/|application\/(?:json|[^;]*\+json|xml|[^;]*\+xml))/i.test(asset.mimeType)
	const textQuery = useQuery({
		queryKey: [...queryKeys.assets, "preview", asset.id],
		queryFn: () => clara.media.preview(asset.id),
		enabled: isText,
	})
	const kind = mediaKind(asset)
	if (kind === "image")
		return <Image src={asset.url} alt={asset.filename} fit="contain" className="media-full-image" />
	if (kind === "audio")
		return (
			<div className="media-audio-preview">
				<MediaIcon asset={asset} size={48} />
				{asset.mimeType === SPEECH_RECIPE_MIME ? (
					<SpeechPlayer assetId={asset.id} />
				) : (
					<audio key={asset.id} src={asset.url} controls preload="metadata">
						Your browser cannot play this audio. Download the file to listen.
					</audio>
				)}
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

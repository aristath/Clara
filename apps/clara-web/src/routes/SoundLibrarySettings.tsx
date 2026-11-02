import {
	Badge,
	Button,
	Checkbox,
	Code,
	Group,
	Select,
	Stack,
	Tabs,
	Text,
	Textarea,
	TextInput,
	Title,
} from "@mantine/core"
import { useQuery, useQueryClient } from "@tanstack/react-query"
import { useEffect, useMemo, useRef, useState } from "react"
import {
	parseSoundSequence,
	validateSoundSequence,
	type SoundCatalog,
	type SoundPreset,
	type SoundRecording,
	type SoundTimelineStep,
} from "@clara/shared"
import { clara } from "../client"
import { SoundSequenceInput } from "./SoundSequenceInput"
import { ErrorPane, LoadingPane } from "../components/DataState"
import "./sounds.css"

const queryKey = ["sound-library"]

export function SoundLibrarySettings({ onDirty, active }: { onDirty: (dirty: boolean) => void; active: boolean }) {
	const client = useQueryClient()
	const inventory = useQuery({
		queryKey,
		queryFn: () => clara.audio.sounds(),
		retry: false,
		refetchOnWindowFocus: false,
	})
	const [loaded, setLoaded] = useState<SoundCatalog | null>(null)
	const [draft, setDraft] = useState<SoundCatalog | null>(null)
	const [selection, setSelection] = useState("")
	const [presetIndex, setPresetIndex] = useState(0)
	const [tab, setTab] = useState<string | null>("library")
	const [search, setSearch] = useState("")
	const [folder, setFolder] = useState<string | null>(null)
	const [performer, setPerformer] = useState<string | null>(null)
	const [onlyUnavailable, setOnlyUnavailable] = useState(false)
	const [onlyUnused, setOnlyUnused] = useState(false)
	const [notice, setNotice] = useState("")
	const [failed, setFailed] = useState(false)
	const [saving, setSaving] = useState(false)
	const [rendering, setRendering] = useState(false)
	const [hostPlaying, setHostPlaying] = useState(false)
	const [hostLoopPlaying, setHostLoopPlaying] = useState(false)
	const [repeatChoice, setRepeatChoice] = useState<{ key: string; value: boolean } | null>(null)
	const [preview, setPreview] = useState<{ url: string; steps: SoundTimelineStep[]; duration: number } | null>(null)
	const [position, setPosition] = useState(0)
	const audio = useRef<HTMLAudioElement>(null)
	const renderRequest = useRef<AbortController | null>(null)
	const playbackWanted = useRef(false)
	const dirty = !!draft && JSON.stringify(draft) !== JSON.stringify(loaded)
	if (inventory.data && !loaded) {
		setLoaded(inventory.data)
		setDraft(structuredClone(inventory.data))
		setSelection(inventory.data.recordings[0]?.id ?? "")
	}
	useEffect(() => {
		onDirty(dirty)
		return () => onDirty(false)
	}, [dirty, onDirty])
	useEffect(
		() => () => {
			renderRequest.current?.abort()
		},
		[],
	)
	useEffect(() => {
		if (preview) return () => URL.revokeObjectURL(preview.url)
	}, [preview])
	useEffect(() => {
		if (!active) {
			playbackWanted.current = false
			audio.current?.pause()
			renderRequest.current?.abort()
		}
	}, [active])
	const usedSoundNames = useMemo(() => {
		const names = new Set<string>()
		for (const preset of draft?.presets ?? []) {
			// Scan every preset, including private/nested ones, and every random alternative.
			// Parse one token at a time so an unfinished draft cannot hide its other references.
			for (const token of preset.sequence.trim().split(/\s+/)) {
				try {
					for (const step of parseSoundSequence(token)) {
						if (step.type === "sound") names.add(step.name)
						else if (step.type === "oneOf") for (const name of step.names) names.add(name)
					}
				} catch {
					// Pauses and incomplete tokens do not reference recordings.
				}
			}
		}
		return names
	}, [draft?.presets])
	const visible = useMemo(
		() =>
			(draft?.recordings ?? []).filter(
				(item) =>
					(!folder || item.folder === folder) &&
					(!performer || item.performer === performer) &&
					(!onlyUnavailable || !item.enabled) &&
					(!onlyUnused || !usedSoundNames.has(item.name)) &&
					`${item.file} ${item.name} ${item.description}`.toLowerCase().includes(search.toLowerCase()),
			),
		[draft, folder, performer, onlyUnavailable, onlyUnused, usedSoundNames, search],
	)
	const selected = draft?.recordings.find((item) => item.id === selection) ?? null
	const preset = draft?.presets[presetIndex] ?? null
	const repeatKey = `${tab}:${presetIndex}:${preset?.loop === true}`
	const repeat = repeatChoice?.key === repeatKey ? repeatChoice.value : tab === "presets" && preset?.loop === true
	const setRepeat = (value: boolean) => setRepeatChoice({ key: repeatKey, value })
	const sequence = tab === "library" ? (selected?.name ?? "") : (preset?.sequence ?? "")
	const sequenceError = (() => {
		if (!sequence || !draft) return ""
		try {
			validateSoundSequence(sequence, draft, { includeDisabled: true })
			return ""
		} catch (err) {
			return (err as Error).message
		}
	})()
	const tokens = (() => {
		try {
			return sequence ? parseSoundSequence(sequence) : []
		} catch {
			return []
		}
	})()

	function tell(message: string, error = false) {
		setNotice(message)
		setFailed(error)
	}
	function patchRecording(patch: Partial<SoundRecording>) {
		if (!draft || !selected) return
		setDraft({
			...draft,
			recordings: draft.recordings.map((item) => (item.id === selected.id ? { ...item, ...patch } : item)),
		})
	}
	function patchPreset(patch: Partial<SoundPreset>) {
		if (!draft) return
		if (patch.sequence !== undefined) {
			stopPreview()
			setPreview(null)
		}
		setDraft({
			...draft,
			presets: draft.presets.map((item, index) => (index === presetIndex ? { ...item, ...patch } : item)),
		})
	}
	async function save() {
		if (!draft) return
		setSaving(true)
		tell("")
		try {
			const saved = await clara.audio.saveSounds(draft)
			setLoaded(saved)
			setDraft(structuredClone(saved))
			client.setQueryData(queryKey, saved)
			tell("Sound library saved. Clara can discover the available names now.")
		} catch (err) {
			tell((err as Error).message, true)
		} finally {
			setSaving(false)
		}
	}
	async function reload() {
		if (dirty && !window.confirm("Discard unsaved sound library changes?")) return
		const result = await inventory.refetch()
		if (result.data) {
			setLoaded(result.data)
			setDraft(structuredClone(result.data))
			tell("")
		}
	}
	function previewInput() {
		if (!draft) throw new Error("The sound library is still loading.")
		if (tab !== "library" || !selected) return { sequence, catalog: draft }
		// An individual recording preview always selects that exact take.
		let name = "preview-recording"
		while (draft.recordings.some((item) => item.name === name)) name += "-take"
		return {
			sequence: name,
			catalog: {
				...draft,
				recordings: draft.recordings.map((item) => (item.id === selected.id ? { ...item, name } : item)),
				presets: [],
			},
		}
	}
	async function playPreview(input?: { sequence: string; catalog: SoundCatalog }) {
		if (!draft) return
		const requested = input ?? previewInput()
		if (!requested.sequence.trim()) return
		renderRequest.current?.abort()
		const controller = new AbortController()
		renderRequest.current = controller
		audio.current?.pause()
		setRendering(true)
		playbackWanted.current = true
		tell("")
		try {
			const result = await clara.audio.previewSounds(requested.sequence, requested.catalog, controller.signal)
			if (controller.signal.aborted) return
			const bytes = Uint8Array.from(atob(result.audioBase64), (character) => character.charCodeAt(0))
			setPreview({
				url: URL.createObjectURL(new Blob([bytes], { type: "audio/wav" })),
				steps: result.steps,
				duration: result.durationSeconds,
			})
			setPosition(0)
		} catch (err) {
			if (!controller.signal.aborted) tell((err as Error).message, true)
		} finally {
			if (renderRequest.current === controller) setRendering(false)
		}
	}
	async function playHost() {
		if (!draft) return
		stopPreview()
		setHostPlaying(true)
		tell("")
		try {
			const input = previewInput()
			await clara.audio.playSounds(
				tab === "presets" && preset?.loop ? preset.name : input.sequence,
				input.catalog,
			)
			setHostLoopPlaying(preset?.loop === true)
			tell(
				preset?.loop
					? "Breathing loop started on Clara’s speakers for 30s, unless replaced or stopped sooner."
					: "Playback on Clara's speakers finished.",
			)
		} catch (err) {
			tell((err as Error).message, true)
		} finally {
			setHostPlaying(false)
		}
	}
	function stopPreview() {
		playbackWanted.current = false
		audio.current?.pause()
		if (audio.current) audio.current.currentTime = 0
		renderRequest.current?.abort()
		setRendering(false)
		setPosition(0)
	}
	function newPreset() {
		if (!draft) return
		const names = new Set([...draft.presets, ...draft.recordings].map((item) => item.name))
		let name = "new-preset",
			suffix = 1
		while (names.has(name)) name = `new-preset-${suffix++}`
		stopPreview()
		setPreview(null)
		setPresetIndex(draft.presets.length)
		setDraft({
			...draft,
			presets: [...draft.presets, { name, description: "", sequence: "", enabled: false, loop: false }],
		})
	}
	if (inventory.isError) return <ErrorPane error={inventory.error} />
	if (!draft) return <LoadingPane />
	const source =
		preview?.url ??
		(selected && tab === "library"
			? `/api/audio/sounds/recording?id=${encodeURIComponent(selected.id)}`
			: undefined)
	const previewPanel = (
		<Stack
			gap="sm"
			className="sound-preview"
			role="region"
			aria-label={tab === "presets" ? "Preset preview" : "Recording preview"}
		>
			<Group justify="space-between">
				<Title order={3}>{tab === "presets" ? "Preview preset" : "Listen"}</Title>
				<Checkbox
					label="Repeat preview"
					checked={repeat}
					onChange={(event) => setRepeat(event.currentTarget.checked)}
				/>
			</Group>
			{!sequence.trim() && (
				<Text size="sm" c="dimmed">
					Add sounds or presets to hear this composition.
				</Text>
			)}
			{sequenceError && (
				<Text role="alert" c="red" size="sm">
					{sequenceError}
				</Text>
			)}
			{tab === "presets" && (
				<Group gap="xs" aria-label="Sequence steps">
					{tokens.map((step, index) => (
						<Badge key={index} variant="outline" color="gray" tt="none">
							{step.type === "sound"
								? step.name
								: step.type === "oneOf"
									? `One of: ${step.names.join(" / ")}`
									: `${step.milliseconds / 1000}s pause`}
						</Badge>
					))}
				</Group>
			)}
			<Group>
				<Button
					onClick={() => void playPreview()}
					loading={rendering}
					disabled={!sequence.trim() || !!sequenceError}
				>
					{tab === "presets" ? "Play preset" : "Play preview"}
				</Button>
				<Button variant="subtle" onClick={stopPreview}>
					Stop preview
				</Button>
				<Button
					variant="default"
					loading={hostPlaying}
					onClick={() => void playHost()}
					disabled={!sequence.trim() || !!sequenceError}
				>
					Test on Clara's speakers
				</Button>
				{(hostPlaying || hostLoopPlaying) && (
					<Button
						variant="subtle"
						onClick={() =>
							void clara.audio
								.stopSounds()
								.then(() => {
									setHostPlaying(false)
									setHostLoopPlaying(false)
								})
								.catch((err: Error) => tell(err.message, true))
						}
					>
						Stop host playback
					</Button>
				)}
			</Group>
			{dirty && (
				<Text size="xs" c="dimmed">
					Playback includes your unsaved edits. Your changes are saved only with Save sound library.
				</Text>
			)}
			{source && (
				<audio
					aria-label="Sound preview"
					key={source}
					ref={audio}
					src={source}
					controls
					loop={tab === "library" && repeat}
					onEnded={() => {
						if (tab === "presets" && repeat && playbackWanted.current) void playPreview()
					}}
					preload="metadata"
					onLoadedMetadata={() => {
						if (preview && playbackWanted.current)
							void audio.current
								?.play()
								.catch(() => tell("Preview is ready. Press Play in the audio player."))
					}}
					onPlay={() => {
						playbackWanted.current = true
					}}
					onTimeUpdate={(event) => setPosition(event.currentTarget.currentTime)}
					onError={() => tell("This recording could not be played.", true)}
				/>
			)}
			{preview && (
				<>
					<Text size="xs" c="dimmed">
						{position.toFixed(2)} / {preview.duration.toFixed(2)} seconds
					</Text>
					<Group gap="xs" aria-label="Playback steps">
						{preview.steps.map((step, index) => (
							<button
								type="button"
								key={index}
								className="sound-step"
								aria-current={
									position >= step.startSeconds && position < step.endSeconds ? "step" : undefined
								}
								onClick={() => {
									if (audio.current) audio.current.currentTime = step.startSeconds
								}}
								title={step.recordingId}
							>
								{tab === "library" && step.recordingId === selected?.id ? selected?.name : step.name}
							</button>
						))}
					</Group>
				</>
			)}
			{tab === "presets" && <Code block>{`play_sfx(${JSON.stringify({ sequence })})`}</Code>}
		</Stack>
	)

	return (
		<Stack gap="md" className="sound-library">
			<Group justify="space-between" align="flex-start">
				<div>
					<Title order={2}>Sound library</Title>
					<Text c="dimmed" size="sm">
						Give whole recordings names, then compose performances with sounds and pauses.
					</Text>
				</div>
				<Group>
					<Button variant="subtle" onClick={() => void reload()} disabled={saving}>
						Reload library
					</Button>
					<Button onClick={() => void save()} loading={saving} disabled={!dirty}>
						Save sound library
					</Button>
				</Group>
			</Group>
			<Text size="sm" c="dimmed">
				{draft.recordings.length} recordings · {draft.recordings.filter((item) => item.enabled).length}{" "}
				available to Clara · {draft.presets.length} {draft.presets.length === 1 ? "preset" : "presets"}
			</Text>
			{notice && (
				<Text role={failed ? "alert" : "status"} c={failed ? "red" : undefined} size="sm">
					{notice}
				</Text>
			)}
			<Tabs
				value={tab}
				onChange={(value) => {
					stopPreview()
					setPreview(null)
					setTab(value)
				}}
			>
				<Tabs.List>
					<Tabs.Tab value="library">Recordings</Tabs.Tab>
					<Tabs.Tab value="presets">Presets</Tabs.Tab>
				</Tabs.List>
				<Tabs.Panel value="library" pt="md">
					<div className="sound-columns">
						<Stack gap="sm">
							<TextInput
								label="Search recordings"
								placeholder="Filename, callable name or description"
								value={search}
								onChange={(event) => setSearch(event.currentTarget.value)}
							/>
							<Group grow>
								<Select
									label="Folder"
									placeholder="All folders"
									clearable
									value={folder}
									onChange={setFolder}
									data={[...new Set(draft.recordings.map((item) => item.folder))].filter(Boolean)}
								/>
								<Select
									label="Performer filter"
									placeholder="All performers"
									clearable
									value={performer}
									onChange={setPerformer}
									data={[...new Set(draft.recordings.map((item) => item.performer))].filter(Boolean)}
								/>
							</Group>
							<Checkbox
								label="Only unavailable to Clara"
								checked={onlyUnavailable}
								onChange={(event) => setOnlyUnavailable(event.currentTarget.checked)}
							/>
							<Checkbox
								label="Only unused in presets"
								description="Not referenced by any preset, including random choices and unsaved edits."
								checked={onlyUnused}
								onChange={(event) => setOnlyUnused(event.currentTarget.checked)}
							/>
							<Text size="xs" c="dimmed" aria-live="polite">
								{visible.length} of {draft.recordings.length} recordings
							</Text>
							<div className="sound-list" aria-label="Recordings">
								{visible.map((item) => (
									<button
										type="button"
										key={item.id}
										className="sound-list-item"
										aria-pressed={selection === item.id}
										onClick={() => {
											stopPreview()
											setPreview(null)
											setSelection(item.id)
										}}
									>
										<span className="sound-item-heading">
											<strong>{item.name}</strong>
											{item.enabled && <span className="sound-available">Available</span>}
										</span>
										<span className="sound-file">
											{item.folder}/{item.file}
										</span>
										{item.description && <span>{item.description}</span>}
									</button>
								))}
								{!visible.length && (
									<Text p="md" size="sm" c="dimmed">
										No recordings match these filters.
									</Text>
								)}
							</div>
						</Stack>
						{selected && (
							<Stack gap="sm" className="sound-editor">
								<Title order={3}>{selected.file}</Title>
								<Text size="xs" c="dimmed">
									{selected.folder}
								</Text>
								<TextInput
									label="Callable name"
									value={selected.name}
									onChange={(event) => patchRecording({ name: event.currentTarget.value })}
									description="Use lowercase names such as chuckle or clean-throat-hard. Matching names form alternative takes."
								/>
								<Textarea
									label="Sound description"
									value={selected.description}
									onChange={(event) => patchRecording({ description: event.currentTarget.value })}
									placeholder="Describe what Clara will hear and when she might use it."
									autosize
									minRows={3}
								/>
								<TextInput
									label="Performer"
									value={selected.performer}
									onChange={(event) => patchRecording({ performer: event.currentTarget.value })}
								/>
								<Checkbox
									label="Available to Clara"
									description="Allow Clara to call this name directly. Presets can use it either way."
									checked={selected.enabled}
									onChange={(event) => patchRecording({ enabled: event.currentTarget.checked })}
								/>
								<Text size="sm" c="dimmed">
									The complete recording plays as supplied. Labels and presets have their own Save
									sound library button.
								</Text>
								{tab === "library" && previewPanel}
							</Stack>
						)}
					</div>
				</Tabs.Panel>
				<Tabs.Panel value="presets" pt="md">
					<div className="sound-columns">
						<Stack gap="sm">
							<Group justify="space-between">
								<Title order={3}>Saved presets</Title>
								<Button variant="light" onClick={newPreset}>
									New preset
								</Button>
							</Group>
							<div className="sound-list" aria-label="Sound presets">
								{draft.presets.map((item, index) => (
									<div className="sound-preset-row" key={index}>
										<button
											type="button"
											className="sound-list-item"
											aria-pressed={presetIndex === index}
											aria-label={`Edit preset ${item.name}`}
											onClick={() => {
												stopPreview()
												setPreview(null)
												setPresetIndex(index)
											}}
										>
											<strong>{item.name}</strong>
											<span>{item.description || "Add a description"}</span>
											<span className="sound-file">{item.sequence || "Empty sequence"}</span>
										</button>
										<Button
											variant="subtle"
											aria-label={`Play preset ${item.name}`}
											loading={rendering && presetIndex === index}
											disabled={!item.sequence.trim()}
											onClick={() => {
												stopPreview()
												setPreview(null)
												setPresetIndex(index)
												void playPreview({ sequence: item.sequence, catalog: draft })
											}}
										>
											Play
										</Button>
									</div>
								))}
								{!draft.presets.length && (
									<Text p="md" c="dimmed" size="sm">
										Create a preset from recordings and pauses. A recording can already contain a
										complete sequence.
									</Text>
								)}
							</div>
						</Stack>
						{preset && (
							<Stack gap="sm" className="sound-editor">
								<TextInput
									label="Preset name"
									value={preset.name}
									onChange={(event) => patchPreset({ name: event.currentTarget.value })}
								/>
								<Textarea
									label="Preset description"
									value={preset.description}
									onChange={(event) => patchPreset({ description: event.currentTarget.value })}
									autosize
									minRows={2}
								/>
								<Select
									label="Playback mode"
									description="Temporary host loops last 30s by default. A preset selected as default breathing keeps looping."
									value={preset.loop ? "loop" : "once"}
									data={[
										{ value: "once", label: "One-shot" },
										{ value: "loop", label: "Loop until replaced" },
									]}
									onChange={(value) => {
										stopPreview()
										patchPreset({ loop: value === "loop" })
									}}
								/>
								<SoundSequenceInput
									key={presetIndex}
									value={preset.sequence}
									onChange={(sequence) => patchPreset({ sequence })}
									catalog={draft}
									presetIndex={presetIndex}
								/>
								<Group>
									<Button
										variant="subtle"
										onClick={() =>
											patchPreset({ sequence: `${preset.sequence.trim()} pause-1s`.trim() })
										}
									>
										Insert 1s pause
									</Button>
									<Checkbox
										label="Available to Clara"
										description="Allow Clara to call this name directly. Other presets can use it either way."
										checked={preset.enabled}
										onChange={(event) => patchPreset({ enabled: event.currentTarget.checked })}
									/>
								</Group>
								{tab === "presets" && previewPanel}
								<Code block>{`play_sfx(${JSON.stringify({ sequence: preset.name })})`}</Code>
								<Button
									color="red"
									variant="subtle"
									onClick={() => {
										if (window.confirm(`Remove preset ${preset.name}? Recordings are preserved.`)) {
											setDraft({
												...draft,
												presets: draft.presets.filter((_, index) => index !== presetIndex),
											})
											setPresetIndex(0)
											stopPreview()
											setPreview(null)
										}
									}}
								>
									Remove preset
								</Button>
							</Stack>
						)}
					</div>
				</Tabs.Panel>
			</Tabs>
		</Stack>
	)
}

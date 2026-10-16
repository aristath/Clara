import {
	ActionIcon,
	Badge,
	Button,
	Card,
	Checkbox,
	Code,
	Group,
	Modal,
	NativeSelect,
	NumberInput,
	PasswordInput,
	ScrollArea,
	Select,
	SimpleGrid,
	Slider,
	Stack,
	Table,
	Tabs,
	Text,
	Textarea,
	TextInput,
	Title,
	Tooltip,
} from "@mantine/core"
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query"
import { ChevronRight, Pencil, Plus, RefreshCw, RotateCcw, Save, Trash2, X } from "lucide-react"
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react"
import {
	DEFAULT_ACTIVITY_HEARTBEAT_MS,
	defaultToolPermissionProfile,
	firstNonEmpty,
	MCP_SERVER_DESCRIPTION_MAX_LENGTH,
	MCP_SERVER_TITLE_MAX_LENGTH,
	normalizeToolPermissions,
	parseReasoningLevels,
	reasoningOptions,
	TOOL_PERMISSION_PROFILES,
	toolPermissionFor,
	type AutonomySettings,
	type DeviceSettings,
	type Identity,
	type IdentityTarget,
	type MCPServerConfig,
	type Settings,
	type ToolCatalogItem,
	type ToolPermissionProfileId,
	type ToolPermissionProfileSettings,
	type ToolPermissionValue,
	type ToolPermissionsSettings,
	type UserPreferences,
} from "@clara/shared"
import { clara } from "../client"
import { formatDateTime } from "../format"
import { CodeEditor } from "../components/CodeEditor"
import { ErrorPane, LoadingPane } from "../components/DataState"
import { confirmDiscardSettingsChanges, setSettingsDirty } from "../dirty-state"
import { queryKeys } from "../query-keys"
import { AutomationRulesPanel } from "../features/automations/AutomationRulesPanel"

const DEFAULT_MEM0_PG_HOST = "127.0.0.1"
const DEFAULT_MEM0_PG_PORT = 5432
const DEFAULT_MEM0_PG_DATABASE = "clara_memories"
const DEFAULT_MEM0_PG_USER = "clara"
const MILLISECONDS_PER_MINUTE = 60_000
const DEFAULT_AUTONOMY: AutonomySettings = {
	generic: { enabled: true, intervalMs: 30 * 60 * 1000, minIdleMs: 10 * 60 * 1000 },
	user: { enabled: true, intervalMs: 5 * 60 * 1000, minIdleMs: 60 * 1000 },
}

const VECTOR_STORE_UI_KEYS = new Set(["host", "port", "dbname", "database", "user", "password"])

type SettingsDraft = ReturnType<typeof draftFromSettings>

export function SettingsView() {
	const queryClient = useQueryClient()
	const settingsQuery = useQuery({
		queryKey: queryKeys.settings,
		queryFn: () => clara.settings.get(),
	})
	const identityQuery = useQuery({
		queryKey: queryKeys.identity,
		queryFn: () => clara.identity.get(),
	})
	const heartbeatQuery = useQuery({
		queryKey: queryKeys.autonomyHeartbeat,
		queryFn: () => clara.autonomy.heartbeat.get(),
	})
	const healthQuery = useQuery({
		queryKey: queryKeys.health,
		queryFn: () => clara.health.get(),
	})
	const playbooksQuery = useQuery({
		queryKey: queryKeys.playbooks.all,
		queryFn: () => clara.playbooks.list(),
	})
	const toolsQuery = useQuery({
		queryKey: queryKeys.tools,
		queryFn: () => clara.tools.catalog(),
		staleTime: 30_000,
	})
	const audioQuery = useQuery({ queryKey: ["audio-outputs"], queryFn: () => clara.audio.outputs(), retry: false })
	const breathingQuery = useQuery({
		queryKey: ["breathing-presets"],
		queryFn: () => clara.audio.breathing(),
		retry: false,
		refetchInterval: 5000,
	})
	const inputQuery = useQuery({ queryKey: ["audio-inputs"], queryFn: () => clara.audio.inputs(), retry: false })
	const voiceStatus = useQuery({
		queryKey: ["voice-status"],
		queryFn: () => clara.audio.voiceStatus(),
		refetchInterval: 1000,
	})
	const microphoneTest = useMutation({ mutationFn: (device: string) => clara.audio.testMicrophone(device) })
	const audioTest = useMutation({ mutationFn: (device: string) => clara.audio.test(device) })

	const [draft, setDraft] = useState<SettingsDraft | null>(null)
	const [snapshot, setSnapshot] = useState("")
	const [notice, setNotice] = useState("")
	const dirtyRef = useRef(false)
	const draftRef = useRef(draft)
	const identityBaseline = useRef<Identity | null>(null)
	const dirty = draft ? stableJson(draft) !== snapshot : false

	useLayoutEffect(() => {
		draftRef.current = draft
		dirtyRef.current = dirty
		setSettingsDirty(dirty)
		return () => setSettingsDirty(false)
	}, [dirty, draft])

	useEffect(() => {
		if (!settingsQuery.data || !identityQuery.data || heartbeatQuery.isLoading) return
		if (dirtyRef.current) return
		identityBaseline.current = identityQuery.data
		const next = draftFromSettings(settingsQuery.data, identityQuery.data, heartbeatQuery.data?.content ?? "")
		setDraft(next)
		setSnapshot(stableJson(next))
		setNotice("")
	}, [settingsQuery.data, identityQuery.data, heartbeatQuery.data, heartbeatQuery.isLoading])

	useEffect(() => {
		if (!dirty) return
		const beforeUnload = (event: BeforeUnloadEvent) => {
			event.preventDefault()
			event.returnValue = ""
		}
		window.addEventListener("beforeunload", beforeUnload)
		return () => window.removeEventListener("beforeunload", beforeUnload)
	}, [dirty])

	const modelOptions = useMemo(() => {
		const models = healthQuery.data?.llm?.models ?? []
		const current = [draft?.defaultModel].filter((model): model is string => Boolean(model))
		return [...new Set([...current, ...models])].map((model) => ({ value: model, label: model }))
	}, [draft?.defaultModel, healthQuery.data?.llm?.models])
	const playbookOptions = useMemo(() => {
		const playbooks = playbooksQuery.data ?? []
		const current = draft?.postRunHookPlaybookId
			? [{ value: draft.postRunHookPlaybookId, label: `${draft.postRunHookPlaybookId} (current)` }]
			: []
		const options = playbooks.map((playbook) => ({ value: playbook.id, label: playbook.name }))
		const byValue = new Map([...current, ...options].map((option) => [option.value, option]))
		return [{ value: "", label: "None" }, ...byValue.values()]
	}, [draft?.postRunHookPlaybookId, playbooksQuery.data])

	const saveMutation = useMutation({
		mutationFn: async (current: SettingsDraft) => {
			if (!settingsQuery.data) throw new Error("Settings not loaded")
			if (
				heartbeatQuery.data &&
				new TextEncoder().encode(current.heartbeatInstructions).byteLength > heartbeatQuery.data.maxBytes
			) {
				throw new Error(`HEARTBEAT.md must not exceed ${heartbeatQuery.data.maxBytes} bytes`)
			}
			const { device, preferences, identity } = payloadFromDraft(current, settingsQuery.data)
			const saves: Promise<unknown>[] = [
				clara.settings.saveDevice(device),
				clara.settings.saveUserPreferences(preferences),
			]
			const baseline = identityBaseline.current
			if (!baseline) throw new Error("Identity not loaded")
			let publishedIdentity = baseline
			const changes = Object.fromEntries(
				(["soul", "user"] as const)
					.filter((target) => identity[target] !== baseline[target])
					.map((target) => [target, identity[target]]),
			)
			if (Object.keys(changes).length)
				saves.push(
					clara.identity
						.save({ ...changes, expectedVersions: baseline.versions ?? {} })
						.then(({ versions }) => {
							publishedIdentity = {
								...baseline,
								...changes,
								versions: { soul: 0, user: 0, ...baseline.versions, ...versions },
							}
							identityBaseline.current = publishedIdentity
						}),
				)
			if (heartbeatQuery.data) saves.push(clara.autonomy.heartbeat.save(current.heartbeatInstructions))
			const results = await Promise.allSettled(saves)
			const failed = results.find((result) => result.status === "rejected")
			if (failed?.status === "rejected") throw failed.reason
			return { draft: current, identity: publishedIdentity }
		},
		onSuccess: async (saved) => {
			const savedSnapshot = stableJson(saved.draft)
			dirtyRef.current = draftRef.current !== null && stableJson(draftRef.current) !== savedSnapshot
			identityBaseline.current = saved.identity
			setSnapshot(savedSnapshot)
			setNotice(dirtyRef.current ? "Saved; newer edits are still unsaved" : "Saved")
			await Promise.all([
				queryClient.invalidateQueries({ queryKey: queryKeys.settings }),
				queryClient.invalidateQueries({ queryKey: queryKeys.identity }),
				queryClient.invalidateQueries({ queryKey: queryKeys.autonomyHeartbeat }),
				queryClient.invalidateQueries({ queryKey: ["identity-versions"] }),
				queryClient.invalidateQueries({ queryKey: queryKeys.health }),
				queryClient.invalidateQueries({ queryKey: ["breathing-presets"] }),
			])
		},
		onError: (error) => setNotice(errorMessage(error)),
	})
	const recoverHeartbeatMutation = useMutation({
		mutationFn: () => clara.autonomy.heartbeat.save(""),
		onSuccess: async () => {
			setNotice("HEARTBEAT.md was replaced with an empty file")
			await queryClient.invalidateQueries({ queryKey: queryKeys.autonomyHeartbeat })
		},
		onError: (error) => setNotice(errorMessage(error)),
	})

	if (settingsQuery.isLoading || identityQuery.isLoading || heartbeatQuery.isLoading)
		return <LoadingPane label="Loading settings" />
	if (settingsQuery.isError)
		return <ErrorPane error={settingsQuery.error} onRetry={() => void settingsQuery.refetch()} />
	if (identityQuery.isError)
		return <ErrorPane error={identityQuery.error} onRetry={() => void identityQuery.refetch()} />
	if (!draft) return <LoadingPane label="Loading settings" />

	function patch(patch: Partial<SettingsDraft>) {
		setDraft((current) => (current ? { ...current, ...patch } : current))
		setNotice("")
	}

	function patchVectorStore(patch: Partial<SettingsDraft["mem0VectorStoreConfig"]>) {
		setDraft((current) =>
			current
				? {
						...current,
						mem0VectorStoreConfig: { ...current.mem0VectorStoreConfig, ...patch },
					}
				: current,
		)
		setNotice("")
	}

	async function refreshSettings() {
		if (dirty && !confirmDiscardSettingsChanges()) return
		if (settingsQuery.data && identityQuery.data) {
			const next = draftFromSettings(
				settingsQuery.data,
				identityQuery.data,
				heartbeatQuery.data?.content ?? draft?.heartbeatInstructions ?? "",
			)
			dirtyRef.current = false
			identityBaseline.current = identityQuery.data
			setSettingsDirty(false)
			setDraft(next)
			setSnapshot(stableJson(next))
			setNotice("")
		}
		await Promise.all([
			settingsQuery.refetch(),
			identityQuery.refetch(),
			heartbeatQuery.refetch(),
			healthQuery.refetch(),
			playbooksQuery.refetch(),
			toolsQuery.refetch(),
		])
	}

	function resetDraft() {
		if (!settingsQuery.data || !identityQuery.data) return
		identityBaseline.current = identityQuery.data
		const next = draftFromSettings(
			settingsQuery.data,
			identityQuery.data,
			heartbeatQuery.data?.content ?? draft?.heartbeatInstructions ?? "",
		)
		setDraft(next)
		setSnapshot(stableJson(next))
		setNotice("")
	}

	return (
		<Stack gap="md" className="settings-workbench">
			<Group justify="space-between" align="flex-start">
				<div>
					<Text c="dimmed" size="sm">
						Runtime, identity, memory, and tool contract.
					</Text>
				</div>
				<Group gap="xs">
					{dirty ? (
						<Badge color="orange" variant="light">
							unsaved
						</Badge>
					) : (
						<Badge color="teal" variant="light">
							saved
						</Badge>
					)}
					<Button
						leftSection={<RefreshCw size={15} />}
						variant="light"
						onClick={() => void refreshSettings()}
					>
						Refresh
					</Button>
					<Button
						leftSection={<RotateCcw size={15} />}
						variant="subtle"
						disabled={!dirty}
						onClick={resetDraft}
					>
						Reset
					</Button>
					<Button
						leftSection={<Save size={15} />}
						loading={saveMutation.isPending}
						disabled={!dirty}
						onClick={() => saveMutation.mutate(draft)}
					>
						Save
					</Button>
				</Group>
			</Group>

			{notice ? <StatusLine text={notice} error={isErrorNotice(notice)} /> : null}

			<Tabs defaultValue="runtime" className="settings-tabs">
				<Tabs.List>
					<Tabs.Tab value="runtime">Runtime</Tabs.Tab>
					<Tabs.Tab value="identity">Identity</Tabs.Tab>
					<Tabs.Tab value="automation">Automation</Tabs.Tab>
					<Tabs.Tab value="memory">Memory</Tabs.Tab>
					<Tabs.Tab value="tools">Tools</Tabs.Tab>
					<Tabs.Tab value="raw">Raw</Tabs.Tab>
				</Tabs.List>

				<Tabs.Panel value="runtime" pt="md">
					<SimpleGrid cols={{ base: 1, lg: 2 }} spacing="md">
						<Card className="panel settings-card">
							<Stack gap="sm">
								<Title order={2}>Clara's voice</Title>
								<Text size="sm" c="dimmed">
									These outputs are connected to Clara's computer. Chat players use the device where
									you open the chat.
								</Text>
								<Select
									label="Audio output"
									searchable
									value={draft.audioOutputDevice || "default"}
									onChange={(value) =>
										patch({ audioOutputDevice: value === "default" ? "" : (value ?? "") })
									}
									data={[
										{ value: "default", label: "System default" },
										...(audioQuery.data?.outputs ?? []).map((output) => ({
											value: output.id,
											label: `${output.label}${output.available ? "" : " (unavailable)"}`,
											disabled: !output.available,
										})),
										...(draft.audioOutputDevice &&
										!audioQuery.data?.outputs.some(
											(output) => output.id === draft.audioOutputDevice,
										)
											? [
													{
														value: draft.audioOutputDevice,
														label: `${draft.audioOutputDevice} (disconnected)`,
													},
												]
											: []),
									]}
								/>
								<Select
									label="Microphone"
									description="Connected to Clara's computer. Used for listening tools; phone recordings use the phone microphone."
									searchable
									value={draft.audioInputDevice || "default"}
									onChange={(value) =>
										patch({ audioInputDevice: value === "default" ? "" : (value ?? "") })
									}
									data={[
										{ value: "default", label: "System default" },
										...(inputQuery.data?.inputs ?? []).map((input) => ({
											value: input.id,
											label: `${input.label}${!input.available ? " (unavailable)" : input.muted ? " (muted)" : ""}`,
											disabled: !input.available,
										})),
										...(draft.audioInputDevice &&
										!inputQuery.data?.inputs.some((input) => input.id === draft.audioInputDevice)
											? [
													{
														value: draft.audioInputDevice,
														label: `${draft.audioInputDevice} (disconnected)`,
													},
												]
											: []),
									]}
								/>
								<Text size="sm" c="dimmed">
									Speech recognition uses Qwen3-ASR. Test microphone records five seconds and shows
									the transcript. Wake listening starts when enabled below.
								</Text>
								<Group>
									<Button
										variant="light"
										size="xs"
										loading={microphoneTest.isPending}
										onClick={() => microphoneTest.mutate(draft.audioInputDevice)}
									>
										Test microphone
									</Button>
									<Button
										variant="subtle"
										size="xs"
										disabled={!microphoneTest.isPending}
										onClick={() =>
											void clara.audio
												.stopRecording()
												.catch((err: Error) => setNotice(err.message))
										}
									>
										Stop recording
									</Button>
								</Group>
								{inputQuery.isError && (
									<Text role="alert" c="red" size="sm">
										{errorMessage(inputQuery.error)}
									</Text>
								)}
								{microphoneTest.isError && (
									<Text role="alert" c="red" size="sm">
										{errorMessage(microphoneTest.error)}
									</Text>
								)}
								{microphoneTest.data && (
									<Stack gap="xs">
										<Text size="sm">
											{microphoneTest.data.ok
												? (microphoneTest.data.transcript?.length ?? 0) === 0
													? "No speech detected."
													: microphoneTest.data.transcript
												: microphoneTest.data.error}
										</Text>
										<audio
											controls
											src={`/api/assets/${microphoneTest.data.assetId}`}
											aria-label="Microphone test recording"
										/>
									</Stack>
								)}
								<Text size="sm" c="dimmed">
									Enable wake-word or always-on listening in a chat’s Chat settings. That chat
									receives spoken messages from this microphone.
								</Text>
								<TextInput
									label="Wake phrase"
									value={draft.wakePhrase}
									maxLength={64}
									onChange={(event) => patch({ wakePhrase: event.currentTarget.value })}
								/>
								<NumberInput
									label="Wake threshold"
									description="Lower values detect more readily; raise this if Clara wakes by mistake. Test with your pronunciation."
									min={0.1}
									max={0.9}
									step={0.05}
									decimalScale={2}
									value={draft.wakeThreshold}
									onChange={(value) => patch({ wakeThreshold: Number(value) })}
								/>
								{voiceStatus.data?.owned && (
									<Stack gap="xs">
										<Text size="sm">Voice listener: {voiceStatus.data.phase}</Text>
										{voiceStatus.data.partial && <Text size="sm">{voiceStatus.data.partial}</Text>}
										{voiceStatus.data.error && (
											<Text size="sm" c="red" role="alert">
												{voiceStatus.data.error}
											</Text>
										)}
										<Button
											size="xs"
											variant="subtle"
											onClick={() =>
												void clara.audio
													.stopVoice()
													.then(() => {
														patch({ wakeEnabled: false })
														void voiceStatus.refetch()
													})
													.catch((err: Error) => setNotice(err.message))
											}
										>
											Stop wake listening
										</Button>
									</Stack>
								)}
								<Checkbox
									label="Automatically play generated speech"
									checked={draft.audioAutoPlay}
									description="Enabled by default. Plays each new clip once on the selected output."
									onChange={(event) => patch({ audioAutoPlay: event.currentTarget.checked })}
								/>
								<SimpleGrid cols={{ base: 1, sm: 2 }} spacing="lg">
									<Stack gap="xs">
										<Text size="sm">Speech volume · {Math.round(draft.speechVolume * 100)}%</Text>
										<Slider
											thumbLabel="Speech volume"
											min={0}
											max={100}
											value={Math.round(draft.speechVolume * 100)}
											onChange={(value) => patch({ speechVolume: value / 100 })}
											label={(value) => `${value}%`}
										/>
									</Stack>
									<Stack gap="xs">
										<Text size="sm">
											Breathing volume · {Math.round(draft.breathingVolume * 100)}%
										</Text>
										<Slider
											thumbLabel="Breathing volume"
											min={0}
											max={100}
											value={Math.round(draft.breathingVolume * 100)}
											onChange={(value) => patch({ breathingVolume: value / 100 })}
											label={(value) => `${value}%`}
										/>
									</Stack>
								</SimpleGrid>
								<Text size="xs" c="dimmed">
									Breathing pauses while speech plays and resumes when it finishes.
								</Text>
								<Select
									label="Default breathing sound"
									description="Loops when idle. A breathing sound chosen by Clara takes precedence."
									value={draft.defaultBreathingPreset || "off"}
									onChange={(value) =>
										patch({ defaultBreathingPreset: value === "off" ? "" : (value ?? "") })
									}
									data={[
										{ value: "off", label: "Off" },
										...(breathingQuery.data?.presets ?? [])
											.filter((preset) => preset.durationSeconds >= 15)
											.map((preset) => ({
												value: preset.filename,
												label: preset.displayName ?? preset.description,
											})),
										...(draft.defaultBreathingPreset &&
										!(breathingQuery.data?.presets ?? []).some(
											(preset) =>
												preset.filename === draft.defaultBreathingPreset &&
												preset.durationSeconds >= 15,
										)
											? [
													{
														value: draft.defaultBreathingPreset,
														label: `${draft.defaultBreathingPreset} (unavailable)`,
													},
												]
											: []),
									]}
								/>
								{breathingQuery.isError && (
									<Text role="alert" size="sm" c="red">
										{errorMessage(breathingQuery.error)}
									</Text>
								)}
								{breathingQuery.data?.status.defaultError && (
									<Text role="alert" size="sm" c="red">
										{breathingQuery.data.status.defaultError}
									</Text>
								)}
								{breathingQuery.data && breathingQuery.data.presets.length === 0 && (
									<Text size="xs" c="dimmed">
										Ask Clara to create a breathing preset to add a sound here.
									</Text>
								)}
								<Group>
									<Button
										variant="light"
										size="xs"
										loading={audioQuery.isFetching}
										onClick={() => void Promise.all([audioQuery.refetch(), inputQuery.refetch()])}
									>
										Refresh devices
									</Button>
									<Button
										variant="light"
										size="xs"
										loading={audioTest.isPending}
										onClick={() => audioTest.mutate(draft.audioOutputDevice)}
									>
										Test output
									</Button>
									<Button
										variant="subtle"
										size="xs"
										onClick={() =>
											void clara.audio.stop().catch((err: Error) => setNotice(err.message))
										}
									>
										Stop playback
									</Button>
								</Group>
								{audioQuery.isError && (
									<Text role="alert" c="red" size="sm">
										{errorMessage(audioQuery.error)}
									</Text>
								)}
								{audioTest.isError && (
									<Text role="alert" c="red" size="sm">
										{errorMessage(audioTest.error)}
									</Text>
								)}
								{audioTest.isSuccess && <Text size="sm">Test tone played on the selected output.</Text>}
							</Stack>
						</Card>
						<Card className="panel settings-card">
							<Stack gap="sm">
								<Title order={2}>LLM</Title>
								<TextInput
									label="Base URL"
									value={draft.llmBaseUrl}
									onChange={(event) => patch({ llmBaseUrl: event.currentTarget.value })}
								/>
								<PasswordInput
									label="API key"
									value={draft.llmApiKey}
									onChange={(event) => patch({ llmApiKey: event.currentTarget.value })}
								/>
								<Select
									label="Default model"
									searchable
									data={modelOptions}
									value={draft.defaultModel}
									onChange={(value) => patch({ defaultModel: value ?? "" })}
								/>
								<TextInput
									label="Reasoning levels"
									description="Comma-separated levels supported by your model, ordered lowest to highest. Subagents default to the first. Leave empty to omit reasoning effort from requests."
									value={draft.reasoningLevels}
									onChange={(event) => patch({ reasoningLevels: event.currentTarget.value })}
								/>
								<Select
									label="Default reasoning level"
									data={parseReasoningLevels(draft.reasoningLevels)}
									value={
										reasoningOptions({
											reasoningLevels: parseReasoningLevels(draft.reasoningLevels),
											defaultReasoningEffort: draft.defaultReasoningEffort,
										}).defaultEffort ?? null
									}
									disabled={!parseReasoningLevels(draft.reasoningLevels).length}
									allowDeselect={false}
									onChange={(value) => patch({ defaultReasoningEffort: value ?? "" })}
								/>
								<TextInput
									label="URL summarizer base URL"
									value={draft.urlSummarizerBaseUrl}
									onChange={(event) => patch({ urlSummarizerBaseUrl: event.currentTarget.value })}
								/>
								<TextInput
									label="Browser search base URL"
									value={draft.browserSearchBaseUrl}
									onChange={(event) => patch({ browserSearchBaseUrl: event.currentTarget.value })}
								/>
								<NumberInput
									label="Activity heartbeat interval (ms)"
									value={draft.activityHeartbeatMs}
									min={100}
									step={100}
									onChange={(value) =>
										patch({ activityHeartbeatMs: numeric(value, DEFAULT_ACTIVITY_HEARTBEAT_MS) })
									}
								/>
							</Stack>
						</Card>
						<Card className="panel settings-card">
							<Stack gap="sm">
								<Title order={2}>User Preferences</Title>
								<NumberInput
									label="Trusted context limit override (tokens)"
									description="0 uses router metadata. A non-zero value is trusted as model capacity when metadata is temporarily unavailable."
									value={draft.contextSize}
									min={0}
									step={1024}
									onChange={(value) => patch({ contextSize: numeric(value, 0) })}
								/>
								<Text size="sm" c="dimmed">
									Chats are stored as Markdown files. Context keeps the latest messages within the
									model limit, with room reserved for its response. Older entries stay in the file and
									can be retrieved when needed.
								</Text>
								<TextInput
									label="Workspace"
									value={draft.workspace}
									onChange={(event) => patch({ workspace: event.currentTarget.value })}
								/>
								<Select
									label="Post-run hook playbook"
									searchable
									data={playbookOptions}
									value={draft.postRunHookPlaybookId}
									onChange={(value) => patch({ postRunHookPlaybookId: value ?? "" })}
								/>
							</Stack>
						</Card>
					</SimpleGrid>
				</Tabs.Panel>

				<Tabs.Panel value="identity" pt="md">
					<SimpleGrid cols={{ base: 1, lg: 2 }} spacing="md">
						<Card className="panel settings-card">
							<Stack gap={4} className="settings-markdown-editor">
								<Text size="sm" fw={500}>
									SOUL
								</Text>
								<CodeEditor
									value={draft.soul}
									onChange={(soul) => patch({ soul })}
									documentId="identity-soul"
									filename="SOUL"
									language="markdown"
									ariaLabel="SOUL"
									minHeight="520px"
								/>
								<IdentityHistory target="soul" label="SOUL" />
							</Stack>
						</Card>
						<Card className="panel settings-card">
							<Stack gap={4} className="settings-markdown-editor">
								<Text size="sm" fw={500}>
									USER
								</Text>
								<CodeEditor
									value={draft.user}
									onChange={(user) => patch({ user })}
									documentId="identity-user"
									filename="USER"
									language="markdown"
									ariaLabel="USER"
									minHeight="520px"
								/>
								<IdentityHistory target="user" label="USER" />
							</Stack>
						</Card>
					</SimpleGrid>
				</Tabs.Panel>

				<Tabs.Panel value="automation" pt="md">
					<AutomationRulesPanel />
					<div className="settings-section-divider" />
					<Card className="panel settings-card" mb="md">
						<Stack gap={4} className="settings-markdown-editor">
							<Text size="sm" fw={500}>
								HEARTBEAT.md
							</Text>
							{heartbeatQuery.data ? (
								<>
									<Text size="xs" c="dimmed" mb="xs">
										Recurring instructions injected into generic autonomy runs. Maximum size:{" "}
										{heartbeatQuery.data.maxBytes / 1024} KiB.
									</Text>
									<CodeEditor
										value={draft.heartbeatInstructions}
										onChange={(heartbeatInstructions) => patch({ heartbeatInstructions })}
										documentId="autonomy-heartbeat"
										filename="HEARTBEAT.md"
										language="markdown"
										ariaLabel="HEARTBEAT.md"
										minHeight="360px"
									/>
								</>
							) : (
								<Stack gap="sm">
									<Text size="sm" c="red">
										HEARTBEAT.md could not be loaded: {errorMessage(heartbeatQuery.error)}
									</Text>
									<Group>
										<Button variant="light" onClick={() => void heartbeatQuery.refetch()}>
											Retry
										</Button>
										<Button
											color="red"
											variant="light"
											loading={recoverHeartbeatMutation.isPending}
											onClick={() => {
												if (window.confirm("Replace HEARTBEAT.md with an empty file?")) {
													recoverHeartbeatMutation.mutate()
												}
											}}
										>
											Replace with empty file
										</Button>
									</Group>
								</Stack>
							)}
						</Stack>
					</Card>
					<SimpleGrid cols={{ base: 1, lg: 2 }} spacing="md">
						<AutonomyCard
							title="Generic Autonomy"
							enabled={draft.genericAutonomyEnabled}
							intervalMs={draft.genericAutonomyIntervalMs}
							minIdleMs={draft.genericAutonomyMinIdleMs}
							onChange={patch}
							prefix="generic"
						/>
						<AutonomyCard
							title="User Autonomy"
							enabled={draft.userAutonomyEnabled}
							intervalMs={draft.userAutonomyIntervalMs}
							minIdleMs={draft.userAutonomyMinIdleMs}
							onChange={patch}
							prefix="user"
						/>
					</SimpleGrid>
					<Card className="panel settings-card" mt="md">
						<Stack gap="sm">
							<Title order={2}>Soul Update</Title>
							<Checkbox
								label="Daily soul update from reaction patterns"
								checked={draft.soulUpdateEnabled}
								onChange={(event) => patch({ soulUpdateEnabled: event.currentTarget.checked })}
							/>
							<Text size="sm" c="dimmed">
								At 03:00 daily, if at least 100 unprocessed reactions have accumulated, Clara summarizes
								the patterns, drafts a SOUL change with MAGI approval, and saves a new identity version.
							</Text>
						</Stack>
					</Card>
				</Tabs.Panel>

				<Tabs.Panel value="memory" pt="md">
					<SimpleGrid cols={{ base: 1, xl: 2 }} spacing="md">
						<Card className="panel settings-card">
							<Stack gap="sm">
								<Title order={2}>Context Injection</Title>
								<Checkbox
									label="Inject relevant memory context"
									checked={draft.memoryContextEnabled}
									onChange={(event) => patch({ memoryContextEnabled: event.currentTarget.checked })}
								/>
								<NumberInput
									label="Memory limit"
									value={draft.memoryContextLimit}
									min={1}
									max={12}
									step={1}
									onChange={(value) => patch({ memoryContextLimit: numeric(value, 5) })}
								/>
								<NumberInput
									label="Minimum score"
									value={draft.memoryContextMinScore}
									min={-10}
									max={10}
									step={0.05}
									onChange={(value) => patch({ memoryContextMinScore: numeric(value, 0.35) })}
								/>
								<NumberInput
									label="Max characters"
									value={draft.memoryContextMaxChars}
									min={400}
									max={6000}
									step={100}
									onChange={(value) => patch({ memoryContextMaxChars: numeric(value, 1600) })}
								/>
								<NumberInput
									label="Timeout (ms)"
									value={draft.memoryContextTimeoutMs}
									min={100}
									max={10000}
									step={100}
									onChange={(value) => patch({ memoryContextTimeoutMs: numeric(value, 1800) })}
								/>
							</Stack>
						</Card>
						<Card className="panel settings-card">
							<Stack gap="sm">
								<Title order={2}>Store</Title>
								<NativeSelect
									label="Memory backend"
									value={draft.memoryBackend ?? ""}
									data={[
										{ value: "", label: "Select a backend", disabled: true },
										{ value: "markdown", label: "Markdown files" },
										{ value: "mem0", label: "Mem0 (unsupported)", disabled: true },
									]}
									onChange={() => patch({ memoryBackend: "markdown" })}
									description="Selecting Markdown does not migrate existing records."
								/>
								{draft.memoryBackend !== "markdown" && (
									<Text c="orange" size="sm">
										Memory storage is unavailable. Select Markdown files to enable it.
									</Text>
								)}
								<TextInput
									label="Memory scope"
									value={draft.mem0UserId}
									onChange={(event) => patch({ mem0UserId: event.currentTarget.value })}
								/>
								<TextInput
									label="Collection"
									value={draft.mem0CollectionName}
									onChange={(event) => patch({ mem0CollectionName: event.currentTarget.value })}
								/>
								<NumberInput
									label="Duplicate threshold"
									value={draft.mem0DuplicateThreshold}
									min={0}
									max={1}
									step={0.01}
									onChange={(value) => patch({ mem0DuplicateThreshold: numeric(value, 0.96) })}
								/>
								<TextInput
									label="Embedding model"
									value={draft.mem0EmbeddingModel}
									onChange={(event) => patch({ mem0EmbeddingModel: event.currentTarget.value })}
								/>
								<NumberInput
									label="Embedding dimensions"
									value={draft.mem0EmbeddingDims}
									min={1}
									step={1}
									onChange={(value) => patch({ mem0EmbeddingDims: numeric(value, 768) })}
								/>
								<TextInput
									label="Embedding base URL"
									value={draft.mem0EmbeddingBaseUrl}
									onChange={(event) => patch({ mem0EmbeddingBaseUrl: event.currentTarget.value })}
								/>
								<PasswordInput
									label="Embedding API key"
									value={draft.mem0EmbeddingApiKey}
									onChange={(event) => patch({ mem0EmbeddingApiKey: event.currentTarget.value })}
								/>
								{draft.memoryBackend === "mem0" && (
									<Stack gap="sm">
										<Text size="sm">Stored legacy configuration (inactive)</Text>
										<Mem0VectorStoreEditor
											config={draft.mem0VectorStoreConfig}
											onChange={patchVectorStore}
										/>
									</Stack>
								)}
							</Stack>
						</Card>
					</SimpleGrid>
				</Tabs.Panel>

				<Tabs.Panel value="tools" pt="md">
					<Card className="panel settings-card">
						<ToolAdministration
							servers={draft.mcpServers}
							onServersChange={(mcpServers) => patch({ mcpServers })}
							permissions={draft.toolPermissions}
							onPermissionsChange={(toolPermissions) => patch({ toolPermissions })}
							tools={toolsQuery.data?.tools ?? []}
							error={
								toolsQuery.data?.mcp?.error ??
								(toolsQuery.isError ? errorMessage(toolsQuery.error) : "")
							}
							loading={toolsQuery.isLoading}
							guardEnabled={draft.toolIntentGuardEnabled}
							guardPreTurnPhrases={draft.toolIntentPreTurnPhrases}
							guardPostTurnPhrases={draft.toolIntentPostTurnPhrases}
							onGuardEnabledChange={(toolIntentGuardEnabled) => patch({ toolIntentGuardEnabled })}
							onGuardPreTurnPhrasesChange={(toolIntentPreTurnPhrases) =>
								patch({ toolIntentPreTurnPhrases })
							}
							onGuardPostTurnPhrasesChange={(toolIntentPostTurnPhrases) =>
								patch({ toolIntentPostTurnPhrases })
							}
						/>
					</Card>
				</Tabs.Panel>

				<Tabs.Panel value="raw" pt="md">
					<Card className="panel settings-card">
						<ScrollArea h="58vh">
							<Code block>{JSON.stringify(settingsQuery.data, null, 2)}</Code>
						</ScrollArea>
					</Card>
				</Tabs.Panel>
			</Tabs>
		</Stack>
	)
}

function Mem0VectorStoreEditor({
	config,
	onChange,
}: {
	config: SettingsDraft["mem0VectorStoreConfig"]
	onChange: (patch: Partial<SettingsDraft["mem0VectorStoreConfig"]>) => void
}) {
	return (
		<Stack gap="sm" className="mem0-vector-store-editor">
			<Title order={3}>PGVector</Title>
			<SimpleGrid cols={{ base: 1, sm: 2 }} spacing="sm">
				<TextInput
					label="Host"
					value={config.host}
					onChange={(event) => onChange({ host: event.currentTarget.value })}
				/>
				<NumberInput
					label="Port"
					value={config.port}
					min={1}
					max={65535}
					step={1}
					onChange={(value) => onChange({ port: numeric(value, DEFAULT_MEM0_PG_PORT) })}
				/>
				<TextInput
					label="Database"
					value={config.dbname}
					onChange={(event) => onChange({ dbname: event.currentTarget.value })}
				/>
				<TextInput
					label="User"
					value={config.user}
					onChange={(event) => onChange({ user: event.currentTarget.value })}
				/>
				<PasswordInput
					label="Password"
					value={config.password}
					onChange={(event) => onChange({ password: event.currentTarget.value })}
				/>
			</SimpleGrid>
			<Stack gap={4} className="memory-json-editor">
				<Text size="sm" fw={500}>
					Advanced vector config JSON
				</Text>
				<CodeEditor
					value={config.rawJson}
					onChange={(rawJson) => onChange({ rawJson })}
					documentId="mem0-vector-store-config"
					filename="vector-store-config.json"
					language="json"
					ariaLabel="Advanced vector config JSON"
					minHeight="220px"
				/>
			</Stack>
		</Stack>
	)
}

function AutonomyCard({
	title,
	enabled,
	intervalMs,
	minIdleMs,
	onChange,
	prefix,
}: {
	title: string
	enabled: boolean
	intervalMs: number
	minIdleMs: number
	onChange: (patch: Partial<SettingsDraft>) => void
	prefix: "generic" | "user"
}) {
	const keys =
		prefix === "generic"
			? {
					enabled: "genericAutonomyEnabled" as const,
					intervalMs: "genericAutonomyIntervalMs" as const,
					minIdleMs: "genericAutonomyMinIdleMs" as const,
				}
			: {
					enabled: "userAutonomyEnabled" as const,
					intervalMs: "userAutonomyIntervalMs" as const,
					minIdleMs: "userAutonomyMinIdleMs" as const,
				}
	return (
		<Card className="panel settings-card">
			<Stack gap="sm">
				<Title order={2}>{title}</Title>
				<Checkbox
					label="Enabled"
					checked={enabled}
					onChange={(event) => onChange({ [keys.enabled]: event.currentTarget.checked })}
				/>
				<NumberInput
					label="Interval (minutes)"
					value={autonomyMinutesFromMilliseconds(intervalMs)}
					min={1000 / MILLISECONDS_PER_MINUTE}
					step={1}
					decimalScale={3}
					onChange={(value) =>
						onChange({ [keys.intervalMs]: autonomyMillisecondsFromMinutes(value, intervalMs) })
					}
				/>
				<NumberInput
					label="Minimum idle time (minutes)"
					value={autonomyMinutesFromMilliseconds(minIdleMs)}
					min={0}
					step={1}
					decimalScale={3}
					onChange={(value) =>
						onChange({ [keys.minIdleMs]: autonomyMillisecondsFromMinutes(value, minIdleMs) })
					}
				/>
			</Stack>
		</Card>
	)
}

export function ToolAdministration({
	servers,
	onServersChange,
	permissions,
	onPermissionsChange,
	tools,
	error,
	loading,
	guardEnabled,
	guardPreTurnPhrases,
	guardPostTurnPhrases,
	onGuardEnabledChange,
	onGuardPreTurnPhrasesChange,
	onGuardPostTurnPhrasesChange,
}: {
	servers: MCPServerConfig[]
	onServersChange: (servers: MCPServerConfig[]) => void
	permissions: ToolPermissionsSettings
	onPermissionsChange: (permissions: ToolPermissionsSettings) => void
	tools: ToolCatalogItem[]
	error: string
	loading: boolean
	guardEnabled: boolean
	guardPreTurnPhrases: string
	guardPostTurnPhrases: string
	onGuardEnabledChange: (enabled: boolean) => void
	onGuardPreTurnPhrasesChange: (phrases: string) => void
	onGuardPostTurnPhrasesChange: (phrases: string) => void
}) {
	const [editorOpened, setEditorOpened] = useState(false)
	const [editingIndex, setEditingIndex] = useState<number | null>(null)
	const [name, setName] = useState("")
	const [title, setTitle] = useState("")
	const [description, setDescription] = useState("")
	const [transport, setTransport] = useState<"stdio" | "http" | "http-adapter">("stdio")
	const [command, setCommand] = useState("")
	const [args, setArgs] = useState("")
	const [env, setEnv] = useState("")
	const [url, setUrl] = useState("")
	const [headers, setHeaders] = useState("")
	const duplicateName = servers.some((server, index) => index !== editingIndex && server.name === name.trim())
	const titleTooLong = title.trim().length > MCP_SERVER_TITLE_MAX_LENGTH
	const descriptionTooLong = description.trim().length > MCP_SERVER_DESCRIPTION_MAX_LENGTH
	const canSave =
		name.trim() &&
		!duplicateName &&
		!titleTooLong &&
		!descriptionTooLong &&
		(transport === "stdio" ? command.trim() : url.trim())
	const mcpToolsByServer = useMemo(() => {
		const grouped = new Map<string, ToolCatalogItem[]>()
		for (const tool of tools) {
			if (tool.source !== "mcp" || !tool.serverName) continue
			grouped.set(tool.serverName, [...(grouped.get(tool.serverName) ?? []), tool])
		}
		return grouped
	}, [tools])
	const builtinGroups = useMemo(() => groupTools(tools.filter((tool) => tool.source === "builtin")), [tools])

	function profileSettings(profile: ToolPermissionProfileId): ToolPermissionProfileSettings {
		return normalizeToolPermissions(permissions).profiles[profile] ?? defaultToolPermissionProfile(profile)
	}

	function defaultValue(profile: ToolPermissionProfileId): ToolPermissionValue {
		return profileSettings(profile).default
	}

	function isAllowed(profile: ToolPermissionProfileId, toolName: string): boolean {
		return toolPermissionFor({ toolPermissions: permissions }, profile, toolName) === "allow"
	}

	function updateProfile(profile: ToolPermissionProfileId, update: (profile: ToolPermissionProfileSettings) => void) {
		const normalized = normalizeToolPermissions(permissions)
		const current = normalized.profiles[profile] ?? defaultToolPermissionProfile(profile)
		const nextProfile: ToolPermissionProfileSettings = {
			default: current.default,
			tools: { ...current.tools },
			common: [...(current.common ?? [])],
		}
		update(nextProfile)
		onPermissionsChange({
			profiles: {
				...normalized.profiles,
				[profile]: nextProfile,
			},
		})
	}

	function setDefault(profile: ToolPermissionProfileId, value: string | null) {
		if (value !== "allow" && value !== "deny") return
		updateProfile(profile, (settings) => {
			settings.default = value
		})
	}

	function setTool(profile: ToolPermissionProfileId, toolName: string, allowed: boolean) {
		updateProfile(profile, (settings) => {
			settings.tools[toolName] = allowed ? "allow" : "deny"
		})
	}

	function isCommon(toolName: string): boolean {
		return profileSettings("chat").common?.includes(toolName) ?? false
	}

	function setCommon(toolName: string, common: boolean) {
		updateProfile("chat", (settings) => {
			const names = new Set(settings.common)
			if (common) names.add(toolName)
			else names.delete(toolName)
			settings.common = [...names]
		})
	}

	function saveServer() {
		if (!canSave) return
		const next: MCPServerConfig =
			transport === "http" || transport === "http-adapter"
				? {
						name: name.trim(),
						title: title.trim(),
						description: description.trim(),
						transport,
						url: url.trim(),
						headers: parseHeaders(headers),
					}
				: {
						name: name.trim(),
						title: title.trim(),
						description: description.trim(),
						transport: "stdio",
						command: command.trim(),
						args: parseMcpArgs(args),
						env: parseEnvironment(env),
					}
		if (editingIndex === null) onServersChange([...servers, next])
		else onServersChange(servers.map((server, index) => (index === editingIndex ? next : server)))
		closeEditor()
	}

	function addServer() {
		resetEditor()
		setEditorOpened(true)
	}

	function editServer(index: number) {
		const server = servers[index]
		if (!server) return
		setEditingIndex(index)
		setName(server.name)
		setTitle(server.title ?? humanMcpTitle(server.name))
		setDescription(server.description ?? "")
		setTransport(server.transport ?? (server.url ? "http" : "stdio"))
		setCommand(server.command ?? "")
		setArgs(server.args?.join("\n") ?? "")
		setEnv(formatEnvironment(server.env))
		setUrl(server.url ?? "")
		setHeaders(formatHeaders(server.headers))
		setEditorOpened(true)
	}

	function resetEditor() {
		setEditingIndex(null)
		setName("")
		setTitle("")
		setDescription("")
		setTransport("stdio")
		setCommand("")
		setArgs("")
		setEnv("")
		setUrl("")
		setHeaders("")
	}

	function closeEditor() {
		setEditorOpened(false)
		resetEditor()
	}

	function removeServer(index: number) {
		onServersChange(servers.filter((_, itemIndex) => itemIndex !== index))
	}

	return (
		<Stack gap="sm">
			<Group justify="space-between" align="center" gap="sm">
				<div>
					<Title order={2}>Tools</Title>
					<Text size="sm" c="dimmed">
						Enable tools for chats and mark common tools to expose them immediately. Other enabled tools are
						available through tool search.
					</Text>
				</div>
				<Tooltip label="Add MCP server">
					<ActionIcon aria-label="Add MCP server" variant="subtle" onClick={addServer}>
						<Plus size={17} />
					</ActionIcon>
				</Tooltip>
			</Group>

			{error ? <StatusLine text={error} error /> : null}
			{loading ? (
				<Text c="dimmed" size="sm">
					Loading tool catalog...
				</Text>
			) : null}

			{servers.length === 0 ? (
				<Text c="dimmed" size="sm">
					No MCP servers configured.
				</Text>
			) : null}

			<div className="tool-administration-list">
				{servers.map((server, index) => {
					const serverTools = [...(mcpToolsByServer.get(server.name) ?? [])].sort((a, b) =>
						a.name.localeCompare(b.name),
					)
					return (
						<CollapsibleToolGroup
							key={`mcp:${server.name}`}
							title={mcpServerTitle(server)}
							description={server.description?.trim() ? server.description.trim() : undefined}
							meta={`${server.name} · ${serverLabel(server)}`}
							tools={serverTools}
							toolLabel={(tool) => mcpChildToolName(tool.name, server.name)}
							emptyText="No tools are currently available from this server."
							isAllowed={isAllowed}
							onPermissionChange={setTool}
							isCommon={isCommon}
							onCommonChange={setCommon}
							actions={
								<Group gap={4} wrap="nowrap">
									{server.headers && Object.keys(server.headers).length > 0 ? (
										<Badge size="xs" variant="light">
											headers
										</Badge>
									) : null}
									<Tooltip label="Edit server">
										<ActionIcon
											aria-label="Edit server"
											variant="subtle"
											onClick={() => editServer(index)}
										>
											<Pencil size={15} />
										</ActionIcon>
									</Tooltip>
									<Tooltip label="Remove server">
										<ActionIcon
											aria-label="Remove server"
											color="red"
											variant="subtle"
											onClick={() => removeServer(index)}
										>
											<Trash2 size={15} />
										</ActionIcon>
									</Tooltip>
								</Group>
							}
						/>
					)
				})}

				{builtinGroups.map((group) => (
					<CollapsibleToolGroup
						key={`builtin:${group.category}`}
						title={group.category}
						meta="Built-in tools"
						tools={group.tools}
						isAllowed={isAllowed}
						onPermissionChange={setTool}
						isCommon={isCommon}
						onCommonChange={setCommon}
					/>
				))}
			</div>

			<details className="tool-administration-settings">
				<summary>
					<Text span size="sm" fw={800}>
						Permission defaults
					</Text>
					<Text size="xs" c="dimmed">
						Fallback access for tools without an explicit override
					</Text>
				</summary>
				<div className="tool-administration-settings-body">
					<SimpleGrid cols={{ base: 1, sm: 2 }} spacing="sm">
						{TOOL_PERMISSION_PROFILES.map((profile) => (
							<Select
								key={profile.id}
								label={`${profile.label} default`}
								description={profile.description}
								data={[
									{ value: "allow", label: "Allow" },
									{ value: "deny", label: "Deny" },
								]}
								value={defaultValue(profile.id)}
								onChange={(value) => setDefault(profile.id, value)}
							/>
						))}
					</SimpleGrid>
				</div>
			</details>

			<details className="tool-administration-settings">
				<summary>
					<Text span size="sm" fw={800}>
						Tool intent guard
					</Text>
					<Text size="xs" c="dimmed">
						Checks that claimed actions are backed by tool use
					</Text>
				</summary>
				<Stack gap="sm" className="tool-administration-settings-body">
					<Checkbox
						label="Enable deterministic tool-intent guard"
						checked={guardEnabled}
						onChange={(event) => onGuardEnabledChange(event.currentTarget.checked)}
					/>
					<Textarea
						label="User request trigger phrases"
						value={guardPreTurnPhrases}
						onChange={(event) => onGuardPreTurnPhrasesChange(event.currentTarget.value)}
						minRows={6}
						autosize
					/>
					<Textarea
						label="Assistant action-claim phrases"
						value={guardPostTurnPhrases}
						onChange={(event) => onGuardPostTurnPhrasesChange(event.currentTarget.value)}
						minRows={6}
						autosize
					/>
				</Stack>
			</details>

			<Modal
				opened={editorOpened}
				onClose={closeEditor}
				title={editingIndex === null ? "Add MCP server" : "Edit MCP server"}
				size="lg"
				centered
			>
				<div className="mcp-editor-grid">
					<TextInput
						label="Name"
						value={name}
						error={duplicateName ? "Server names must be unique" : undefined}
						onChange={(event) => setName(event.currentTarget.value)}
					/>
					<Select
						label="Transport"
						data={[
							{ value: "stdio", label: "stdio" },
							{ value: "http", label: "HTTP" },
							{ value: "http-adapter", label: "HTTP adapter" },
						]}
						value={transport}
						onChange={(value) =>
							setTransport(value === "http" || value === "http-adapter" ? value : "stdio")
						}
					/>
					<TextInput
						className="mcp-wide"
						label="Title"
						value={title}
						maxLength={MCP_SERVER_TITLE_MAX_LENGTH + 1}
						error={
							titleTooLong ? `Title must be at most ${MCP_SERVER_TITLE_MAX_LENGTH} characters` : undefined
						}
						onChange={(event) => setTitle(event.currentTarget.value)}
					/>
					<Textarea
						className="mcp-wide"
						label="Description"
						value={description}
						maxLength={MCP_SERVER_DESCRIPTION_MAX_LENGTH + 1}
						error={
							descriptionTooLong
								? `Description must be at most ${MCP_SERVER_DESCRIPTION_MAX_LENGTH} characters`
								: undefined
						}
						autosize
						minRows={2}
						onChange={(event) => setDescription(event.currentTarget.value)}
					/>
					{transport === "http" || transport === "http-adapter" ? (
						<>
							<TextInput
								className="mcp-wide"
								label="URL"
								value={url}
								onChange={(event) => setUrl(event.currentTarget.value)}
							/>
							<Textarea
								className="mcp-wide"
								label="Headers"
								value={headers}
								autosize
								minRows={2}
								onChange={(event) => setHeaders(event.currentTarget.value)}
							/>
						</>
					) : (
						<>
							<TextInput
								className="mcp-wide"
								label="Command"
								value={command}
								onChange={(event) => setCommand(event.currentTarget.value)}
							/>
							<Textarea
								className="mcp-wide"
								label="Args"
								value={args}
								autosize
								minRows={2}
								description="One argument per line"
								onChange={(event) => setArgs(event.currentTarget.value)}
							/>
							<Textarea
								className="mcp-wide"
								label="Environment"
								value={env}
								autosize
								minRows={2}
								description="One NAME=value entry per line"
								onChange={(event) => setEnv(event.currentTarget.value)}
							/>
						</>
					)}
					<Group className="mcp-editor-actions" justify="flex-end" gap="xs">
						<Button variant="subtle" leftSection={<X size={15} />} onClick={closeEditor}>
							Cancel
						</Button>
						<Button
							leftSection={editingIndex === null ? <Plus size={15} /> : <Save size={15} />}
							disabled={!canSave}
							onClick={saveServer}
						>
							{editingIndex === null ? "Add server" : "Save changes"}
						</Button>
					</Group>
				</div>
			</Modal>
		</Stack>
	)
}

function CollapsibleToolGroup({
	title,
	description,
	meta,
	tools,
	toolLabel = (tool) => tool.name,
	emptyText = "No tools found in this group.",
	actions,
	isAllowed,
	onPermissionChange,
	isCommon,
	onCommonChange,
}: {
	title: string
	description?: string
	meta: string
	tools: ToolCatalogItem[]
	toolLabel?: (tool: ToolCatalogItem) => string
	emptyText?: string
	actions?: ReactNode
	isAllowed: (profile: ToolPermissionProfileId, toolName: string) => boolean
	onPermissionChange: (profile: ToolPermissionProfileId, toolName: string, allowed: boolean) => void
	isCommon: (toolName: string) => boolean
	onCommonChange: (toolName: string, common: boolean) => void
}) {
	const [expanded, setExpanded] = useState(false)

	return (
		<section className="tool-administration-group">
			<div className="tool-administration-group-header">
				<button
					type="button"
					className="tool-administration-group-toggle"
					aria-expanded={expanded}
					onClick={() => setExpanded((current) => !current)}
				>
					<ChevronRight
						size={17}
						aria-hidden="true"
						className={expanded ? "tool-administration-chevron expanded" : "tool-administration-chevron"}
					/>
					<span className="tool-administration-group-copy">
						<Text span size="sm" fw={800}>
							{title}
						</Text>
						{description ? (
							<Text component="span" size="xs">
								{description}
							</Text>
						) : null}
						<Text component="span" size="xs" c="dimmed">
							{meta}
						</Text>
					</span>
					<Badge variant="light" className="tool-administration-count">
						{tools.length}
					</Badge>
				</button>
				{actions ? <div className="tool-administration-group-actions">{actions}</div> : null}
			</div>

			{expanded ? (
				<div className="tool-administration-group-body">
					{tools.length > 0 ? (
						<Table.ScrollContainer minWidth={680}>
							<Table className="tool-permission-table">
								<Table.Thead>
									<Table.Tr>
										<Table.Th>Tool</Table.Th>
										{TOOL_PERMISSION_PROFILES.map((profile) => (
											<Table.Th key={profile.id}>{profile.label}</Table.Th>
										))}
										<Table.Th>Common</Table.Th>
									</Table.Tr>
								</Table.Thead>
								<Table.Tbody>
									{tools.map((tool) => (
										<Table.Tr key={`${tool.source}-${tool.serverName ?? ""}-${tool.name}`}>
											<Table.Td>
												<Text size="sm" fw={700} className="mono-value" title={tool.name}>
													{toolLabel(tool)}
												</Text>
												{tool.description ? (
													<Text size="xs" c="dimmed">
														{tool.description}
													</Text>
												) : null}
											</Table.Td>
											{TOOL_PERMISSION_PROFILES.map((profile) => (
												<Table.Td key={profile.id}>
													<Checkbox
														aria-label={`${profile.label} ${tool.name}`}
														checked={isAllowed(profile.id, tool.name)}
														onChange={(event) =>
															onPermissionChange(
																profile.id,
																tool.name,
																event.currentTarget.checked,
															)
														}
													/>
												</Table.Td>
											))}
											<Table.Td>
												<Checkbox
													aria-label={`Common ${tool.name}`}
													checked={isCommon(tool.name)}
													disabled={!isAllowed("chat", tool.name)}
													onChange={(event) =>
														onCommonChange(tool.name, event.currentTarget.checked)
													}
												/>
											</Table.Td>
										</Table.Tr>
									))}
								</Table.Tbody>
							</Table>
						</Table.ScrollContainer>
					) : (
						<Text c="dimmed" size="sm">
							{emptyText}
						</Text>
					)}
				</div>
			) : null}
		</section>
	)
}

function StatusLine({ text, error = false }: { text: string; error?: boolean }) {
	return (
		<div className={error ? "status-banner error" : "status-banner"}>
			<Text size="sm">{text}</Text>
		</div>
	)
}

function IdentityHistory({ target, label }: { target: IdentityTarget; label: string }) {
	const queryClient = useQueryClient()
	const versionsQuery = useQuery({
		queryKey: ["identity-versions", target],
		queryFn: () => clara.identity.versions(target),
	})
	const restoreMutation = useMutation({
		mutationFn: (version: number) =>
			clara.identity.restore(target, version, versionsQuery.data?.versions[0]?.version ?? 0),
		onSuccess: () =>
			Promise.all([
				queryClient.invalidateQueries({ queryKey: queryKeys.identity }),
				queryClient.invalidateQueries({ queryKey: ["identity-versions", target] }),
			]),
	})

	const versions = versionsQuery.data?.versions ?? []
	if (versions.length <= 1) return null

	return (
		<Stack gap={4} pt="xs">
			<Text size="xs" c="dimmed">
				{label} history · {versions.length} versions
			</Text>
			<ScrollArea.Autosize mah={140}>
				<Stack gap={2}>
					{versions.map((v, index) => (
						<Group key={v.version} justify="space-between" gap="xs" wrap="nowrap">
							<Text size="xs" c={index === 0 ? undefined : "dimmed"}>
								v{v.version}
								{index === 0 ? " (current)" : ""} · {formatDateTime(v.updatedAt)}
							</Text>
							{index > 0 && (
								<Tooltip label={`Restore v${v.version} as the newest version`}>
									<ActionIcon
										size="sm"
										variant="subtle"
										aria-label={`Restore ${label} version ${v.version}`}
										loading={restoreMutation.isPending}
										onClick={() => restoreMutation.mutate(v.version)}
									>
										<RotateCcw size={14} />
									</ActionIcon>
								</Tooltip>
							)}
						</Group>
					))}
				</Stack>
			</ScrollArea.Autosize>
		</Stack>
	)
}

function draftFromSettings(settings: Settings, identity: Identity, heartbeatInstructions: string) {
	const autonomy = normalizeAutonomy(settings.autonomy)
	const memoryContext = settings.memoryContext ?? {}
	const mem0 = settings.memoryStore?.mem0 ?? {}
	const mem0VectorStoreConfig = vectorStoreDraftFromConfig(mem0.vectorStoreConfig)
	const toolIntentGuard = settings.toolIntentGuard ?? { enabled: true, preTurnPhrases: [], postTurnPhrases: [] }
	return {
		llmBaseUrl: settings.llmBaseUrl ?? "",
		llmApiKey: settings.llmApiKey ?? "",
		defaultModel: settings.defaultModel ?? "",
		reasoningLevels: reasoningOptions(settings).levels.join(", "),
		defaultReasoningEffort: reasoningOptions(settings).defaultEffort ?? "",
		urlSummarizerBaseUrl: settings.urlSummarizerBaseUrl ?? "",
		browserSearchBaseUrl: settings.browserSearchBaseUrl ?? "",
		audioInputDevice: settings.audioInputDevice ?? "",
		audioOutputDevice: settings.audioOutputDevice ?? "",
		audioAutoPlay: settings.audioAutoPlay !== false,
		speechVolume: settings.speechVolume ?? 1,
		breathingVolume: settings.breathingVolume ?? 0.25,
		defaultBreathingPreset: settings.defaultBreathingPreset ?? "",
		wakeEnabled: settings.wakeWord?.enabled ?? false,
		wakePhrase: settings.wakeWord?.phrase ?? "Clara",
		wakeSessionId: settings.wakeWord?.sessionId ?? "",
		wakeThreshold: settings.wakeWord?.threshold ?? 0.1,
		activityHeartbeatMs: settings.activityHeartbeatMs ?? DEFAULT_ACTIVITY_HEARTBEAT_MS,
		contextSize: settings.contextSize ?? 0,
		workspace: settings.workspace ?? "",
		soulUpdateEnabled: settings.soulUpdate?.enabled !== false,
		postRunHookPlaybookId: settings.postRunHook?.playbookId ?? "",
		soul: identity.soul ?? "",
		user: identity.user ?? "",
		heartbeatInstructions,
		genericAutonomyEnabled: autonomy.generic.enabled,
		genericAutonomyIntervalMs: autonomy.generic.intervalMs,
		genericAutonomyMinIdleMs: autonomy.generic.minIdleMs,
		userAutonomyEnabled: autonomy.user.enabled,
		userAutonomyIntervalMs: autonomy.user.intervalMs,
		userAutonomyMinIdleMs: autonomy.user.minIdleMs,
		memoryContextEnabled: memoryContext.enabled !== false,
		memoryContextLimit: memoryContext.limit ?? 5,
		memoryContextMinScore: memoryContext.minScore ?? 0.35,
		memoryContextMaxChars: memoryContext.maxChars ?? 1600,
		memoryContextTimeoutMs: memoryContext.timeoutMs ?? 1800,
		memoryBackend: settings.memoryStore?.backend,
		mem0UserId: mem0.userId ?? "user-1",
		mem0CollectionName: mem0.collectionName ?? "clara_memories",
		mem0VectorStoreConfig,
		mem0EmbeddingModel: mem0.embeddingModel ?? "ibm-granite/granite-embedding-311m-multilingual-r2",
		mem0EmbeddingBaseUrl: mem0.embeddingBaseUrl ?? "",
		mem0EmbeddingApiKey: mem0.embeddingApiKey ?? "",
		mem0EmbeddingDims: mem0.embeddingDims ?? 768,
		mem0DuplicateThreshold: mem0.duplicateThreshold ?? 0.96,
		mcpServers: (settings.mcpServers ?? []).map((server) => cloneServer(server)),
		toolPermissions: normalizeToolPermissions(settings.toolPermissions),
		toolIntentGuardEnabled: toolIntentGuard.enabled,
		toolIntentPreTurnPhrases: phrasesToText(toolIntentGuard.preTurnPhrases),
		toolIntentPostTurnPhrases: phrasesToText(toolIntentGuard.postTurnPhrases),
	}
}

function payloadFromDraft(
	draft: SettingsDraft,
	source: Settings,
): {
	device: DeviceSettings
	preferences: UserPreferences
	identity: Identity
} {
	const vectorStoreConfig = vectorStoreConfigFromDraft(draft.mem0VectorStoreConfig)
	const device: DeviceSettings = {
		audioInputDevice: draft.audioInputDevice,
		audioOutputDevice: draft.audioOutputDevice,
		audioAutoPlay: draft.audioAutoPlay,
		speechVolume: draft.speechVolume,
		breathingVolume: draft.breathingVolume,
		wakeWord: {
			enabled: draft.wakeEnabled,
			phrase: draft.wakePhrase,
			sessionId: draft.wakeSessionId,
			threshold: draft.wakeThreshold,
		},
		llmBaseUrl: draft.llmBaseUrl,
		llmApiKey: draft.llmApiKey,
		defaultModel: draft.defaultModel,
		reasoningLevels: parseReasoningLevels(draft.reasoningLevels),
		defaultReasoningEffort:
			reasoningOptions({
				reasoningLevels: parseReasoningLevels(draft.reasoningLevels),
				defaultReasoningEffort: draft.defaultReasoningEffort,
			}).defaultEffort ?? "",
		urlSummarizerBaseUrl: draft.urlSummarizerBaseUrl.trim() || undefined,
		browserSearchBaseUrl: draft.browserSearchBaseUrl.trim() || undefined,
		activityHeartbeatMs: Math.max(100, Math.floor(draft.activityHeartbeatMs)),
		mcpServers: draft.mcpServers.map((server) => cloneServer(server)),
		toolPermissions: normalizeToolPermissions(draft.toolPermissions),
		toolIntentGuard: {
			enabled: draft.toolIntentGuardEnabled,
			preTurnPhrases: phrasesFromText(draft.toolIntentPreTurnPhrases),
			postTurnPhrases: phrasesFromText(draft.toolIntentPostTurnPhrases),
		},
		autonomy: {
			generic: {
				enabled: draft.genericAutonomyEnabled,
				intervalMs: Math.max(1000, Math.floor(draft.genericAutonomyIntervalMs)),
				minIdleMs: Math.max(0, Math.floor(draft.genericAutonomyMinIdleMs)),
			},
			user: {
				enabled: draft.userAutonomyEnabled,
				intervalMs: Math.max(1000, Math.floor(draft.userAutonomyIntervalMs)),
				minIdleMs: Math.max(0, Math.floor(draft.userAutonomyMinIdleMs)),
			},
		},
		soulUpdate: { enabled: draft.soulUpdateEnabled },
		memoryStore: {
			...source.memoryStore,
			...(draft.memoryBackend ? { backend: draft.memoryBackend } : {}),
			mem0: {
				...(source.memoryStore?.mem0 ?? {}),
				userId: draft.mem0UserId.trim() || "user-1",
				collectionName: draft.mem0CollectionName.trim() || "clara_memories",
				vectorStoreProvider: "pgvector",
				vectorStoreConfig,
				embeddingModel: draft.mem0EmbeddingModel.trim() || "ibm-granite/granite-embedding-311m-multilingual-r2",
				embeddingBaseUrl: draft.mem0EmbeddingBaseUrl.trim() || undefined,
				embeddingApiKey: draft.mem0EmbeddingApiKey || undefined,
				embeddingDims: Math.max(1, Math.floor(draft.mem0EmbeddingDims)),
				disableHistory: source.memoryStore?.mem0?.disableHistory ?? true,
				infer: source.memoryStore?.mem0?.infer ?? false,
				duplicateThreshold: Math.max(0, Math.min(1, draft.mem0DuplicateThreshold)),
			},
		},
	}
	if (draft.postRunHookPlaybookId) device.postRunHook = { playbookId: draft.postRunHookPlaybookId }

	const preferences: UserPreferences = {
		defaultBreathingPreset: draft.defaultBreathingPreset,
		contextSize: Math.max(0, Math.floor(draft.contextSize)),
		workspace: draft.workspace,

		memoryContext: {
			enabled: draft.memoryContextEnabled,
			limit: Math.max(1, Math.floor(draft.memoryContextLimit)),
			minScore: draft.memoryContextMinScore,
			maxChars: Math.max(200, Math.floor(draft.memoryContextMaxChars)),
			timeoutMs: Math.max(100, Math.floor(draft.memoryContextTimeoutMs)),
		},
	}
	return {
		device,
		preferences,
		identity: {
			soul: draft.soul,
			user: draft.user,
		},
	}
}

function normalizeAutonomy(value: Settings["autonomy"]): AutonomySettings {
	return {
		generic: { ...DEFAULT_AUTONOMY.generic, ...(value?.generic ?? {}) },
		user: { ...DEFAULT_AUTONOMY.user, ...(value?.user ?? {}) },
	}
}

function cloneServer(server: MCPServerConfig): MCPServerConfig {
	return {
		...server,
		args: server.args ? [...server.args] : undefined,
		env: server.env ? { ...server.env } : undefined,
		headers: server.headers ? { ...server.headers } : undefined,
	}
}

function serverLabel(server: MCPServerConfig): string {
	if (server.transport === "http") return server.url ?? ""
	if (server.transport === "http-adapter") return `${server.url ?? ""} (/tools adapter)`
	return `${server.command ?? ""}${server.args?.length ? ` ${server.args.join(" ")}` : ""}`
}

function parseHeaders(value: string): Record<string, string> | undefined {
	const headers: Record<string, string> = {}
	for (const line of value.split(/\r?\n/)) {
		const trimmed = line.trim()
		if (!trimmed) continue
		const index = trimmed.indexOf(":")
		if (index <= 0) continue
		headers[trimmed.slice(0, index).trim()] = trimmed.slice(index + 1).trim()
	}
	return Object.keys(headers).length ? headers : undefined
}

function formatHeaders(value: Record<string, string> | undefined): string {
	return Object.entries(value ?? {})
		.map(([name, content]) => `${name}: ${content}`)
		.join("\n")
}

function parseEnvironment(value: string): Record<string, string> | undefined {
	const environment: Record<string, string> = {}
	for (const line of value.split(/\r?\n/)) {
		const index = line.indexOf("=")
		if (index <= 0) continue
		environment[line.slice(0, index).trim()] = line.slice(index + 1).trim()
	}
	return Object.keys(environment).length ? environment : undefined
}

function formatEnvironment(value: Record<string, string> | undefined): string {
	return Object.entries(value ?? {})
		.map(([name, content]) => `${name}=${content}`)
		.join("\n")
}

function parseMcpArgs(value: string): string[] {
	return value
		.split(/\r?\n/)
		.map((argument) => argument.trim())
		.filter(Boolean)
}

function humanMcpTitle(name: string): string {
	return name
		.trim()
		.replace(/[-_]+/g, " ")
		.replace(/\b\w/g, (character) => character.toLocaleUpperCase())
}

function mcpServerTitle(server: MCPServerConfig): string {
	return firstNonEmpty(server.title) ?? humanMcpTitle(server.name)
}

function vectorStoreDraftFromConfig(value: unknown) {
	const config = recordFromUnknown(value)
	const host = stringFromRecord(config, "host", DEFAULT_MEM0_PG_HOST)
	const port = numberFromRecord(config, "port", DEFAULT_MEM0_PG_PORT)
	const dbname = stringFromRecord(config, "dbname", stringFromRecord(config, "database", DEFAULT_MEM0_PG_DATABASE))
	const user = stringFromRecord(config, "user", DEFAULT_MEM0_PG_USER)
	const password = stringFromRecord(config, "password", "")
	const rawJson = JSON.stringify(config, null, 2)
	return { host, port, dbname, user, password, rawJson }
}

function vectorStoreConfigFromDraft(draft: ReturnType<typeof vectorStoreDraftFromConfig>): Record<string, unknown> {
	const rawConfig = parseVectorStoreRaw(draft.rawJson)
	const extras = Object.fromEntries(Object.entries(rawConfig).filter(([key]) => !VECTOR_STORE_UI_KEYS.has(key)))
	return {
		...extras,
		host: draft.host.trim() || DEFAULT_MEM0_PG_HOST,
		port: Math.max(1, Math.min(65535, Math.floor(draft.port || DEFAULT_MEM0_PG_PORT))),
		dbname: draft.dbname.trim() || DEFAULT_MEM0_PG_DATABASE,
		user: draft.user.trim() || DEFAULT_MEM0_PG_USER,
		password: draft.password,
	}
}

function parseVectorStoreRaw(value: string): Record<string, unknown> {
	const trimmed = value.trim()
	if (!trimmed) return {}
	const parsed: unknown = JSON.parse(trimmed)
	if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
		throw new Error("Vector store config must be a JSON object")
	}
	return parsed as Record<string, unknown>
}

function recordFromUnknown(value: unknown): Record<string, unknown> {
	return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {}
}

function stringFromRecord(record: Record<string, unknown>, key: string, fallback: string): string {
	const value = record[key]
	return typeof value === "string" ? value : fallback
}

function numberFromRecord(record: Record<string, unknown>, key: string, fallback: number): number {
	const value = record[key]
	if (typeof value === "number" && Number.isFinite(value)) return value
	if (typeof value === "string" && value.trim()) {
		const parsed = Number(value)
		if (Number.isFinite(parsed)) return parsed
	}
	return fallback
}

function groupTools(items: ToolCatalogItem[]): { category: string; tools: ToolCatalogItem[] }[] {
	const map = new Map<string, ToolCatalogItem[]>()
	for (const tool of items) {
		const category = tool.category || "Other"
		map.set(category, [...(map.get(category) ?? []), tool])
	}
	return [...map.entries()]
		.map(([category, group]) => ({
			category,
			tools: [...group].sort((a, b) => a.name.localeCompare(b.name)),
		}))
		.sort((a, b) => a.category.localeCompare(b.category))
}

function mcpChildToolName(toolName: string, serverName: string): string {
	const prefix = `mcp__${serverName}__`
	return toolName.startsWith(prefix) ? toolName.slice(prefix.length) : toolName
}

function phrasesToText(phrases: string[] | undefined): string {
	return (phrases ?? []).join("\n")
}

function phrasesFromText(text: string): string[] {
	return [
		...new Set(
			text
				.split(/\r?\n/)
				.map((line) => line.trim())
				.filter(Boolean),
		),
	]
}

function numeric(value: string | number, fallback: number): number {
	const next = Number(value)
	return Number.isFinite(next) ? next : fallback
}

export function autonomyMinutesFromMilliseconds(value: number): number {
	return value / MILLISECONDS_PER_MINUTE
}

export function autonomyMillisecondsFromMinutes(value: string | number, fallbackMs: number): number {
	if (typeof value === "string" && !value.trim()) return fallbackMs
	const minutes = Number(value)
	return Number.isFinite(minutes) ? minutes * MILLISECONDS_PER_MINUTE : fallbackMs
}

function stableJson(value: unknown): string {
	return JSON.stringify(value)
}

function errorMessage(error: unknown): string {
	if (error instanceof SyntaxError) return `Invalid JSON: ${error.message}`
	return error instanceof Error ? error.message : String(error)
}

function isErrorNotice(value: string): boolean {
	return /\b(error|failed|invalid|required|must)\b/i.test(value)
}

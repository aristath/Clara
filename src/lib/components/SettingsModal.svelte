<script lang="ts">
	import { onMount } from "svelte"
	import McpServersSection from "$lib/components/settings/McpServersSection.svelte"
	import ToolPermissionsSection from "$lib/components/settings/ToolPermissionsSection.svelte"
	import { DEFAULT_ACTIVITY_HEARTBEAT_MS, normalizeActivityHeartbeatMs } from "$lib/activity-heartbeat"
	import { DEFAULT_AUTONOMY_SETTINGS, normalizeAutonomySettings } from "$lib/autonomy-settings"
	import { errorMessage } from "$lib/errors"
	import {
		normalizeToolIntentGuard,
		phrasesFromText,
		phrasesToText,
	} from "$lib/tool-intent-guard"
	import type { DeviceSettings, MCPServerConfig, Settings, UserPreferences } from "$lib/types/settings"
	import type { ToolCatalogItem } from "$lib/types/tools"
	import {
		memoryContextFromForm,
		memoryContextFromSettings,
		memoryStoreFormFromSettings,
		memoryStoreFromForm,
		memoryStoreFromSettings,
		workingMemoryContextFromForm,
		workingMemoryContextFromSettings,
		type MemoryStoreForm,
	} from "$lib/settings-form"
	import { normalizeToolPermissions } from "$lib/tool-permissions"

	let {
		open = $bindable(false),
		models = [],
		settings: initial,
		onsave,
	}: {
		open: boolean
		models: string[]
		settings: Settings
		onsave: (s: Settings) => void
	} = $props()

	let llmBaseUrl = $state("")
	let llmApiKey = $state("")
	let defaultModel = $state("")
	let activityHeartbeatMs = $state(DEFAULT_ACTIVITY_HEARTBEAT_MS)
	let contextSize = $state(0)
	let workspace = $state("")
	let mcpServers = $state<MCPServerConfig[]>([])
	let toolPermissions = $state(normalizeToolPermissions(undefined))
	let toolIntentGuardEnabled = $state(true)
	let toolIntentPreTurnPhrases = $state("")
	let toolIntentPostTurnPhrases = $state("")
	let toolOptions = $state<ToolCatalogItem[]>([])
	let toolOptionsError = $state("")
	let postRunHook = $state<{ taskId: string } | undefined>(undefined)
	let genericAutonomyEnabled = $state(DEFAULT_AUTONOMY_SETTINGS.generic.enabled)
	let genericAutonomyIntervalMs = $state(DEFAULT_AUTONOMY_SETTINGS.generic.intervalMs)
	let genericAutonomyMinIdleMs = $state(DEFAULT_AUTONOMY_SETTINGS.generic.minIdleMs)
	let userAutonomyEnabled = $state(DEFAULT_AUTONOMY_SETTINGS.user.enabled)
	let userAutonomyIntervalMs = $state(DEFAULT_AUTONOMY_SETTINGS.user.intervalMs)
	let userAutonomyMinIdleMs = $state(DEFAULT_AUTONOMY_SETTINGS.user.minIdleMs)
	let memoryContextEnabled = $state(true)
	let memoryContextLimit = $state(5)
	let memoryContextMinScore = $state(0.35)
	let memoryContextMaxChars = $state(1600)
	let memoryContextTimeoutMs = $state(1800)
	let workingMemoryPastDays = $state(7)
	let workingMemoryFutureDays = $state(7)
	let mem0UserId = $state("user-1")
	let mem0CollectionName = $state("clara_memories")
	let mem0VectorStoreConfig = $state("")
	let mem0EmbeddingModel = $state("ibm-granite/granite-embedding-311m-multilingual-r2")
	let mem0EmbeddingBaseUrl = $state("")
	let mem0EmbeddingApiKey = $state("")
	let mem0EmbeddingDims = $state("768")
	let mem0DuplicateThreshold = $state(0.96)
	let taskOptions = $state<Array<{ id: string; name: string }>>([])
	let soul = $state("")
	let user = $state("")
	let saving = $state(false)
	let error = $state("")
	// Snapshot of values when the modal opens, used to detect unsaved edits.
	let snapshot = $state("")
	let modelOptions = $derived(defaultModel && !models.includes(defaultModel) ? [defaultModel, ...models] : models)
	const mem0VectorStoreConfigPlaceholder = '{"host":"127.0.0.1","port":5432,"user":"clara","dbname":"clara_memories"}'

	onMount(() => {
		let cancelled = false
		const source = initial
		const initialServers = source.mcpServers ? [...source.mcpServers.map((s) => ({ ...s }))] : []
		const initialToolPermissions = normalizeToolPermissions(source.toolPermissions)
		const initialToolIntentGuard = normalizeToolIntentGuard(source.toolIntentGuard)
		const initialPostRunHook = source.postRunHook ? { ...source.postRunHook } : undefined
		const initialAutonomy = normalizeAutonomySettings(source.autonomy)
		const initialMemoryContext = memoryContextFromSettings(source)
		const initialWorkingMemoryContext = workingMemoryContextFromSettings(source)
		const initialMemoryStore = memoryStoreFromSettings(source)
		llmBaseUrl = source.llmBaseUrl
		llmApiKey = source.llmApiKey
		defaultModel = source.defaultModel
		activityHeartbeatMs = source.activityHeartbeatMs ?? DEFAULT_ACTIVITY_HEARTBEAT_MS
		contextSize = source.contextSize ?? 0
		workspace = source.workspace ?? ""
		mcpServers = initialServers
		toolPermissions = initialToolPermissions
		toolIntentGuardEnabled = initialToolIntentGuard.enabled
		toolIntentPreTurnPhrases = phrasesToText(initialToolIntentGuard.preTurnPhrases)
		toolIntentPostTurnPhrases = phrasesToText(initialToolIntentGuard.postTurnPhrases)
		postRunHook = initialPostRunHook
		genericAutonomyEnabled = initialAutonomy.generic.enabled
		genericAutonomyIntervalMs = initialAutonomy.generic.intervalMs
		genericAutonomyMinIdleMs = initialAutonomy.generic.minIdleMs
		userAutonomyEnabled = initialAutonomy.user.enabled
		userAutonomyIntervalMs = initialAutonomy.user.intervalMs
		userAutonomyMinIdleMs = initialAutonomy.user.minIdleMs
		memoryContextEnabled = initialMemoryContext.enabled
		memoryContextLimit = initialMemoryContext.limit
		memoryContextMinScore = initialMemoryContext.minScore
		memoryContextMaxChars = initialMemoryContext.maxChars
		memoryContextTimeoutMs = initialMemoryContext.timeoutMs
		workingMemoryPastDays = initialWorkingMemoryContext.pastDays
		workingMemoryFutureDays = initialWorkingMemoryContext.futureDays
		applyMemoryStore(initialMemoryStore)
		snapshot = serializeValues({
			llmBaseUrl: source.llmBaseUrl,
			llmApiKey: source.llmApiKey,
			defaultModel: source.defaultModel,
			urlSummarizerBaseUrl: source.urlSummarizerBaseUrl,
			activityHeartbeatMs: source.activityHeartbeatMs ?? DEFAULT_ACTIVITY_HEARTBEAT_MS,
			contextSize: source.contextSize ?? 0,
			workspace: source.workspace ?? "",
			mcpServers: initialServers,
			toolPermissions: initialToolPermissions,
			toolIntentGuard: initialToolIntentGuard,
			postRunHook: initialPostRunHook,
			autonomy: initialAutonomy,
			workingMemoryContext: initialWorkingMemoryContext,
			memoryContext: initialMemoryContext,
			memoryStore: initialMemoryStore,
			soul: "",
			user: "",
		})

		void fetchIdentity().then((identity) => {
			if (!identity || cancelled) return
			soul = identity.soul
			user = identity.user
			snapshot = serializeValues({
				llmBaseUrl: source.llmBaseUrl,
				llmApiKey: source.llmApiKey,
				defaultModel: source.defaultModel,
				urlSummarizerBaseUrl: source.urlSummarizerBaseUrl,
				activityHeartbeatMs: source.activityHeartbeatMs ?? DEFAULT_ACTIVITY_HEARTBEAT_MS,
				contextSize: source.contextSize ?? 0,
				workspace: source.workspace ?? "",
				mcpServers: initialServers,
				toolPermissions: initialToolPermissions,
				toolIntentGuard: initialToolIntentGuard,
				postRunHook: initialPostRunHook,
				autonomy: initialAutonomy,
				workingMemoryContext: initialWorkingMemoryContext,
				memoryContext: initialMemoryContext,
				memoryStore: initialMemoryStore,
				soul: identity.soul,
				user: identity.user,
			})
		})
		void fetchTasks().then((tasks) => {
			if (cancelled) return
			taskOptions = tasks
		})
		void fetchToolOptions().then((result) => {
			if (cancelled) return
			toolOptions = result.tools
			toolOptionsError = result.error
		})
		return () => { cancelled = true }
	})

	function currentValues(): string {
		return serializeValues({
			llmBaseUrl,
			llmApiKey,
			defaultModel,
			urlSummarizerBaseUrl: initial.urlSummarizerBaseUrl,
			activityHeartbeatMs,
			contextSize,
			workspace,
			mcpServers,
			toolPermissions,
			toolIntentGuard: currentToolIntentGuard(),
			postRunHook,
			autonomy: currentAutonomySettings(),
			workingMemoryContext: currentWorkingMemoryContext(),
			memoryContext: currentMemoryContext(),
			memoryStore: currentMemoryStore(),
			soul,
			user,
		})
	}

	function serializeValues(values: {
		llmBaseUrl: string
		llmApiKey: string
		defaultModel: string
		urlSummarizerBaseUrl: string | undefined
		activityHeartbeatMs: number
		contextSize: number
		workspace: string
		mcpServers: MCPServerConfig[]
		toolPermissions: Settings["toolPermissions"]
		toolIntentGuard: NonNullable<Settings["toolIntentGuard"]>
		postRunHook: { taskId: string } | undefined
		autonomy: NonNullable<Settings["autonomy"]>
		workingMemoryContext: Required<NonNullable<Settings["workingMemoryContext"]>>
		memoryContext: Required<NonNullable<Settings["memoryContext"]>>
		memoryStore: NonNullable<Settings["memoryStore"]>
		soul: string
		user: string
	}): string {
		return JSON.stringify(values)
	}

	function currentMemoryContext(): Required<NonNullable<Settings["memoryContext"]>> {
		return memoryContextFromForm({
			enabled: memoryContextEnabled,
			limit: memoryContextLimit,
			minScore: memoryContextMinScore,
			maxChars: memoryContextMaxChars,
			timeoutMs: memoryContextTimeoutMs,
		})
	}

	function currentWorkingMemoryContext(): Required<NonNullable<Settings["workingMemoryContext"]>> {
		return workingMemoryContextFromForm({
			pastDays: workingMemoryPastDays,
			futureDays: workingMemoryFutureDays,
		})
	}

	function currentToolIntentGuard(): NonNullable<Settings["toolIntentGuard"]> {
		return normalizeToolIntentGuard({
			enabled: toolIntentGuardEnabled,
			preTurnPhrases: phrasesFromText(toolIntentPreTurnPhrases),
			postTurnPhrases: phrasesFromText(toolIntentPostTurnPhrases),
		})
	}

	function currentAutonomySettings(): NonNullable<Settings["autonomy"]> {
		return normalizeAutonomySettings({
			generic: {
				enabled: genericAutonomyEnabled,
				intervalMs: genericAutonomyIntervalMs,
				minIdleMs: genericAutonomyMinIdleMs,
			},
			user: {
				enabled: userAutonomyEnabled,
				intervalMs: userAutonomyIntervalMs,
				minIdleMs: userAutonomyMinIdleMs,
			},
		})
	}

	function applyMemoryStore(memoryStore: NonNullable<Settings["memoryStore"]>) {
		const form = memoryStoreFormFromSettings({ ...initial, memoryStore })
		mem0UserId = form.userId
		mem0CollectionName = form.collectionName
		mem0VectorStoreConfig = form.vectorStoreConfigText
		mem0EmbeddingModel = form.embeddingModel
		mem0EmbeddingBaseUrl = form.embeddingBaseUrl
		mem0EmbeddingApiKey = form.embeddingApiKey
		mem0EmbeddingDims = form.embeddingDimsText
		mem0DuplicateThreshold = form.duplicateThreshold
	}

	function currentMemoryStoreForm(): MemoryStoreForm {
		return {
			userId: mem0UserId,
			collectionName: mem0CollectionName,
			vectorStoreConfigText: mem0VectorStoreConfig,
			embeddingModel: mem0EmbeddingModel,
			embeddingBaseUrl: mem0EmbeddingBaseUrl,
			embeddingApiKey: mem0EmbeddingApiKey,
			embeddingDimsText: mem0EmbeddingDims,
			duplicateThreshold: mem0DuplicateThreshold,
		}
	}

	function currentMemoryStore(strict = false): NonNullable<Settings["memoryStore"]> {
		return memoryStoreFromForm(currentMemoryStoreForm(), strict)
	}

	function currentDeviceSettings(): DeviceSettings {
		const settings: DeviceSettings = {
			llmBaseUrl,
			llmApiKey,
			defaultModel,
			urlSummarizerBaseUrl: initial.urlSummarizerBaseUrl,
			activityHeartbeatMs: normalizeActivityHeartbeatMs(activityHeartbeatMs),
			mcpServers,
			toolPermissions,
			toolIntentGuard: currentToolIntentGuard(),
			autonomy: currentAutonomySettings(),
			workingMemoryContext: currentWorkingMemoryContext(),
			memoryStore: currentMemoryStore(true),
		}
		if (postRunHook) settings.postRunHook = postRunHook
		return settings
	}

	function currentUserPreferences(): UserPreferences {
		return {
			contextSize,
			workspace,
			memoryContext: currentMemoryContext(),
		}
	}

	function isDirty(): boolean {
		return currentValues() !== snapshot
	}

	async function fetchIdentity(): Promise<{ soul: string; user: string } | null> {
		try {
			const res = await fetch("/api/identity")
			if (!res.ok) return null
			const data = await res.json()
			return { soul: data.soul ?? "", user: data.user ?? "" }
		} catch {
			return null
		}
	}

	async function fetchTasks(): Promise<Array<{ id: string; name: string }>> {
		try {
			const res = await fetch("/api/tasks")
			if (!res.ok) return []
			const data = await res.json()
			return Array.isArray(data)
				? data
					.filter((task) => typeof task?.id === "string" && typeof task?.name === "string")
					.map((task) => ({ id: task.id, name: task.name }))
				: []
		} catch {
			return []
		}
	}

	async function fetchToolOptions(): Promise<{ tools: ToolCatalogItem[]; error: string }> {
		try {
			const res = await fetch("/api/tools")
			if (!res.ok) return { tools: [], error: "Could not load tool permissions." }
			const data = await res.json()
			return {
				tools: Array.isArray(data.tools) ? data.tools.filter(isToolCatalogItem) : [],
				error: data.mcp?.ok === false && typeof data.mcp.error === "string"
					? `MCP tools unavailable: ${data.mcp.error}`
					: "",
			}
		} catch (err: unknown) {
			return { tools: [], error: errorMessage(err) }
		}
	}

	function isToolCatalogItem(value: unknown): value is ToolCatalogItem {
		return typeof value === "object"
			&& value !== null
			&& typeof (value as ToolCatalogItem).name === "string"
			&& typeof (value as ToolCatalogItem).category === "string"
			&& ((value as ToolCatalogItem).source === "builtin" || (value as ToolCatalogItem).source === "mcp")
	}

	async function save() {
		saving = true
		error = ""
		try {
			const deviceSettings = currentDeviceSettings()
			const userPreferences = currentUserPreferences()
			const [deviceRes, preferencesRes, identityRes] = await Promise.all([
				fetch("/api/settings/device", {
					method: "POST",
					headers: { "Content-Type": "application/json" },
					body: JSON.stringify(deviceSettings),
				}),
				fetch("/api/settings/user-preferences", {
					method: "POST",
					headers: { "Content-Type": "application/json" },
					body: JSON.stringify(userPreferences),
				}),
				fetch("/api/identity", {
					method: "PUT",
					headers: { "Content-Type": "application/json" },
					body: JSON.stringify({ soul, user }),
				}),
			])
			if (!deviceRes.ok) throw new Error(await deviceRes.text())
			if (!preferencesRes.ok) throw new Error(await preferencesRes.text())
			if (!identityRes.ok) throw new Error(await identityRes.text())
			onsave({ ...deviceSettings, ...userPreferences })
			open = false
		} catch (err: unknown) {
			error = errorMessage(err)
		} finally {
			saving = false
		}
	}

	function onbackdrop(e: MouseEvent) {
		if (e.target !== e.currentTarget) return
		closeWithDirtyCheck()
	}

	function closeWithDirtyCheck() {
		if (isDirty() && !confirm("Discard unsaved settings changes?")) return
		open = false
	}
</script>

{#if open}
	<!-- svelte-ignore a11y_click_events_have_key_events -->
	<div class="backdrop" role="presentation" onclick={onbackdrop}>
		<div class="modal">
			<h2>Settings</h2>

			<section>
				<h3>Device Runtime</h3>
				<label>
					<span>Base URL</span>
					<input bind:value={llmBaseUrl} type="text" placeholder="http://localhost:8080/v1" />
				</label>
				<label>
					<span>API key</span>
					<input bind:value={llmApiKey} type="password" placeholder="local" />
				</label>
				<label>
					<span>Default model</span>
					<select bind:value={defaultModel}>
						<option value="">— select —</option>
						{#each modelOptions as m}
							<option value={m}>{m}{models.includes(m) ? "" : " (unavailable)"}</option>
						{/each}
					</select>
				</label>
				<label>
					<span>Activity heartbeat interval (ms)</span>
					<input bind:value={activityHeartbeatMs} type="number" min="100" step="100" placeholder="1500" />
				</label>
			</section>

			<section>
				<h3>User Preferences</h3>
				<label>
					<span>Context size (tokens) — 0 to disable compaction</span>
					<input bind:value={contextSize} type="number" min="0" step="1024" placeholder="0" />
				</label>
				<label>
					<span>Workspace — path the LLM treats as @/ (defaults to this user profile)</span>
					<input bind:value={workspace} type="text" placeholder="~/.clara/users/user-1" />
				</label>
			</section>

			<section>
				<h3>Identity</h3>
				<label>
					<span>SOUL.md — agent identity (system message)</span>
					<textarea bind:value={soul} rows="6" placeholder="You are a helpful, terse assistant. You like elegant code…"></textarea>
				</label>
				<label>
					<span>USER.md — about the user (system message)</span>
					<textarea bind:value={user} rows="6" placeholder="The user's name is …, they work as …, they prefer …"></textarea>
				</label>
			</section>

			<section>
				<h3>Automation</h3>
				<label>
					<span>Post-run hook task</span>
					<select
						value={postRunHook?.taskId ?? ""}
						onchange={(e) => {
							const taskId = (e.target as HTMLSelectElement).value
							postRunHook = taskId ? { taskId } : undefined
						}}
					>
						<option value="">— none —</option>
						{#if postRunHook && !taskOptions.some((task) => task.id === postRunHook?.taskId)}
							<option value={postRunHook.taskId}>{postRunHook.taskId} (unavailable)</option>
						{/if}
						{#each taskOptions as task}
							<option value={task.id}>{task.name}</option>
						{/each}
					</select>
				</label>
				<div class="automation-grid">
					<div class="automation-lane">
						<label class="checkbox-row">
							<input bind:checked={genericAutonomyEnabled} type="checkbox" />
							<span>Generic autonomy</span>
						</label>
						<label>
							<span>Generic interval (ms)</span>
							<input bind:value={genericAutonomyIntervalMs} type="number" min="1000" step="1000" />
						</label>
						<label>
							<span>Generic minimum idle time (ms)</span>
							<input bind:value={genericAutonomyMinIdleMs} type="number" min="0" step="1000" />
						</label>
					</div>
					<div class="automation-lane">
						<label class="checkbox-row">
							<input bind:checked={userAutonomyEnabled} type="checkbox" />
							<span>User autonomy</span>
						</label>
						<label>
							<span>User interval (ms)</span>
							<input bind:value={userAutonomyIntervalMs} type="number" min="1000" step="1000" />
						</label>
						<label>
							<span>User minimum idle time (ms)</span>
							<input bind:value={userAutonomyMinIdleMs} type="number" min="0" step="1000" />
						</label>
					</div>
				</div>
			</section>

			<ToolPermissionsSection
				bind:permissions={toolPermissions}
				tools={toolOptions}
				error={toolOptionsError}
			/>

			<section>
				<h3>Tool Intent Guard</h3>
				<label class="checkbox-row">
					<input bind:checked={toolIntentGuardEnabled} type="checkbox" />
					<span>Enable deterministic tool-intent guard</span>
				</label>
				<label>
					<span>User request trigger phrases</span>
					<textarea
						bind:value={toolIntentPreTurnPhrases}
						rows="8"
						placeholder={"check\nread\ncommit\npush\ndeploy"}
					></textarea>
				</label>
				<label>
					<span>Assistant action-claim phrases</span>
					<textarea
						bind:value={toolIntentPostTurnPhrases}
						rows="8"
						placeholder={"I'll check\nI saved\nI will remember\nI queued"}
					></textarea>
				</label>
			</section>

			<section>
				<h3>Memory</h3>
				<h4>Context</h4>
				<label class="checkbox-row">
					<input bind:checked={memoryContextEnabled} type="checkbox" />
					<span>Inject relevant memory context</span>
				</label>
				<div class="grid-fields">
					<label>
						<span>Memory limit</span>
						<input bind:value={memoryContextLimit} type="number" min="1" max="12" step="1" />
					</label>
					<label>
						<span>Minimum score</span>
						<input bind:value={memoryContextMinScore} type="number" min="-10" max="10" step="0.05" />
					</label>
					<label>
						<span>Max characters</span>
						<input bind:value={memoryContextMaxChars} type="number" min="400" max="6000" step="100" />
					</label>
					<label>
						<span>Timeout (ms)</span>
						<input bind:value={memoryContextTimeoutMs} type="number" min="100" max="10000" step="100" />
					</label>
				</div>
				<h4>Memory</h4>
				<div class="grid-fields">
					<label>
						<span>Past window (days)</span>
						<input bind:value={workingMemoryPastDays} type="number" min="0" step="0.5" />
					</label>
					<label>
						<span>Future window (days)</span>
						<input bind:value={workingMemoryFutureDays} type="number" min="0" step="0.5" />
					</label>
				</div>
				<h4>Store</h4>
				<div class="grid-fields">
					<label>
						<span>Mem0 user ID</span>
						<input bind:value={mem0UserId} type="text" placeholder="user-1" />
					</label>
					<label>
						<span>Collection</span>
						<input bind:value={mem0CollectionName} type="text" placeholder="clara_memories" />
					</label>
					<label>
						<span>Duplicate threshold</span>
						<input bind:value={mem0DuplicateThreshold} type="number" min="0" max="1" step="0.01" />
					</label>
					<label>
						<span>Embedding model</span>
						<input bind:value={mem0EmbeddingModel} type="text" placeholder="ibm-granite/granite-embedding-311m-multilingual-r2" />
					</label>
					<label>
						<span>Embedding dimensions</span>
						<input bind:value={mem0EmbeddingDims} type="number" min="1" step="1" placeholder="768" />
					</label>
					<label>
						<span>Embedding base URL</span>
						<input bind:value={mem0EmbeddingBaseUrl} type="text" placeholder="https://api.openai.com/v1" />
					</label>
					<label>
						<span>Embedding API key</span>
						<input bind:value={mem0EmbeddingApiKey} type="password" placeholder="OPENAI_API_KEY" />
					</label>
				</div>
				<details class="add-server">
					<summary>Advanced vector config</summary>
					<label>
						<span>Vector store config JSON</span>
						<textarea bind:value={mem0VectorStoreConfig} rows="5" placeholder={mem0VectorStoreConfigPlaceholder}></textarea>
					</label>
				</details>
			</section>

			<McpServersSection bind:servers={mcpServers} />

			{#if error}
				<p class="error">{error}</p>
			{/if}

			<div class="actions">
				<button class="secondary" onclick={closeWithDirtyCheck}>Cancel</button>
				<button onclick={save} disabled={saving}>
					{saving ? "Saving…" : "Save"}
				</button>
			</div>
		</div>
	</div>
{/if}

<style>
	.backdrop {
		position: fixed;
		inset: 0;
		background: rgba(0, 0, 0, 0.6);
		display: flex;
		align-items: center;
		justify-content: center;
		z-index: 100;
	}

	.modal {
		background: var(--surface);
		border: 1px solid var(--border);
		border-radius: 6px;
		padding: 1.5rem;
		width: 520px;
		max-width: calc(100vw - 2rem);
		max-height: calc(100vh - 4rem);
		overflow-y: auto;
		display: flex;
		flex-direction: column;
		gap: 1.25rem;
	}

	h2 { margin: 0; font-size: 1.2rem; }

	section { display: flex; flex-direction: column; gap: 0.75rem; }

	h3 {
		margin: 0;
		font-size: 0.75rem;
		text-transform: uppercase;
		letter-spacing: 0.08em;
		color: var(--muted);
		border-bottom: 1px solid var(--border);
		padding-bottom: 0.35rem;
	}

	h4 {
		margin: 0.25rem 0 -0.25rem;
		font-size: 0.72rem;
		text-transform: uppercase;
		letter-spacing: 0.06em;
		color: var(--muted);
	}

	label { display: flex; flex-direction: column; gap: 0.35rem; }

	label span {
		font-size: 0.85rem;
		color: var(--muted);
		text-transform: uppercase;
		letter-spacing: 0.05em;
	}

	input, select, textarea {
		background: var(--bg);
		border: 1px solid var(--border);
		color: var(--text);
		padding: 0.5rem 0.6rem;
		border-radius: 4px;
		font-family: inherit;
		font-size: 1rem;
		width: 100%;
		box-sizing: border-box;
		resize: vertical;
	}

	input:focus, select:focus, textarea:focus {
		outline: 1px solid var(--primary);
		border-color: var(--primary);
	}

	.checkbox-row {
		flex-direction: row;
		align-items: center;
		gap: 0.55rem;
	}

	.checkbox-row input {
		width: auto;
		flex: 0 0 auto;
	}

	.checkbox-row span {
		text-transform: none;
		letter-spacing: 0;
		color: var(--text);
	}

	.grid-fields {
		display: grid;
		grid-template-columns: repeat(2, minmax(0, 1fr));
		gap: 0.75rem;
	}

	.automation-grid {
		display: grid;
		grid-template-columns: repeat(2, minmax(0, 1fr));
		gap: 0.75rem;
	}

	.automation-lane {
		display: flex;
		flex-direction: column;
		gap: 0.65rem;
		border: 1px solid var(--border);
		border-radius: 4px;
		padding: 0.75rem;
	}

	@media (max-width: 560px) {
		.grid-fields,
		.automation-grid {
			grid-template-columns: 1fr;
		}
	}

	details.add-server { border: 1px solid var(--border); border-radius: 4px; }

	details summary {
		padding: 0.5rem 0.7rem;
		font-size: 0.9rem;
		cursor: pointer;
		color: var(--muted);
		user-select: none;
	}

	details summary:hover { color: var(--text); }

	.actions {
		display: flex;
		gap: 0.5rem;
		justify-content: flex-end;
		margin-top: 0.25rem;
	}

	button {
		background: var(--primary);
		color: #000;
		border: none;
		padding: 0.5rem 1.1rem;
		border-radius: 4px;
		cursor: pointer;
		font-family: inherit;
		font-size: 1rem;
	}

	button:disabled { opacity: 0.5; cursor: default; }

	button.secondary {
		background: transparent;
		color: var(--muted);
		border: 1px solid var(--border);
	}

	button.secondary:hover:not(:disabled) { color: var(--text); }

	.error { color: var(--error); font-size: 0.8rem; margin: 0; }
</style>

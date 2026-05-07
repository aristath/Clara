<script lang="ts">
	import { onMount } from "svelte"
	import { errorMessage } from "$lib/errors"
	import type { DeviceSettings, MCPServerConfig, Settings, UserPreferences } from "$lib/types/settings"
	import { parseArgs } from "$lib/parse-args"
	import {
		memoryContextFromForm,
		memoryContextFromSettings,
		memoryStoreFormFromSettings,
		memoryStoreFromForm,
		memoryStoreFromSettings,
		type MemoryStoreForm,
	} from "$lib/settings-form"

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
	let contextSize = $state(0)
	let workspace = $state("")
	let mcpServers = $state<MCPServerConfig[]>([])
	let postRunHook = $state<{ taskId: string } | undefined>(undefined)
	let memoryContextEnabled = $state(true)
	let memoryContextLimit = $state(5)
	let memoryContextMinScore = $state(0.35)
	let memoryContextMaxChars = $state(1600)
	let memoryContextTimeoutMs = $state(1800)
	let mem0UserId = $state("assistant")
	let mem0CollectionName = $state("assistant_memories")
	let mem0VectorStoreProvider = $state("pgvector")
	let mem0VectorStoreConfig = $state("")
	let mem0VectorDbPath = $state("")
	let mem0HistoryDbPath = $state("")
	let mem0HistoryEnabled = $state(false)
	let mem0Infer = $state(false)
	let mem0EmbeddingModel = $state("ibm-granite/granite-embedding-311m-multilingual-r2")
	let mem0EmbeddingBaseUrl = $state("")
	let mem0EmbeddingApiKey = $state("")
	let mem0EmbeddingDims = $state("768")
	let mem0LlmModel = $state("")
	let mem0LlmBaseUrl = $state("")
	let mem0LlmApiKey = $state("")
	let mem0DuplicateThreshold = $state(0.96)
	let taskOptions = $state<Array<{ id: string; name: string }>>([])
	let soul = $state("")
	let user = $state("")
	let saving = $state(false)
	let error = $state("")
	// Snapshot of values when the modal opens, used to detect unsaved edits.
	let snapshot = $state("")
	let modelOptions = $derived(defaultModel && !models.includes(defaultModel) ? [defaultModel, ...models] : models)
	const mem0VectorStoreConfigPlaceholder = '{"host":"127.0.0.1","port":5432,"user":"assistant","dbname":"assistant_memories"}'

	// New-server form state
	let newName = $state("")
	let newCommand = $state("")
	let newArgs = $state("")
	let newEnv = $state("")

	onMount(() => {
		let cancelled = false
		const source = initial
		const initialServers = source.mcpServers ? [...source.mcpServers.map((s) => ({ ...s }))] : []
		const initialPostRunHook = source.postRunHook ? { ...source.postRunHook } : undefined
		const initialMemoryContext = memoryContextFromSettings(source)
		const initialMemoryStore = memoryStoreFromSettings(source)
		llmBaseUrl = source.llmBaseUrl
		llmApiKey = source.llmApiKey
		defaultModel = source.defaultModel
		contextSize = source.contextSize ?? 0
		workspace = source.workspace ?? ""
		mcpServers = initialServers
		postRunHook = initialPostRunHook
		memoryContextEnabled = initialMemoryContext.enabled
		memoryContextLimit = initialMemoryContext.limit
		memoryContextMinScore = initialMemoryContext.minScore
		memoryContextMaxChars = initialMemoryContext.maxChars
		memoryContextTimeoutMs = initialMemoryContext.timeoutMs
		applyMemoryStore(initialMemoryStore)
		snapshot = serializeValues({
			llmBaseUrl: source.llmBaseUrl,
			llmApiKey: source.llmApiKey,
			defaultModel: source.defaultModel,
			contextSize: source.contextSize ?? 0,
			workspace: source.workspace ?? "",
			mcpServers: initialServers,
			postRunHook: initialPostRunHook,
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
				contextSize: source.contextSize ?? 0,
				workspace: source.workspace ?? "",
				mcpServers: initialServers,
				postRunHook: initialPostRunHook,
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
		return () => { cancelled = true }
	})

	function currentValues(): string {
		return serializeValues({
			llmBaseUrl,
			llmApiKey,
			defaultModel,
			contextSize,
			workspace,
			mcpServers,
			postRunHook,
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
		contextSize: number
		workspace: string
		mcpServers: MCPServerConfig[]
		postRunHook: { taskId: string } | undefined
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

	function applyMemoryStore(memoryStore: NonNullable<Settings["memoryStore"]>) {
		const form = memoryStoreFormFromSettings({ ...initial, memoryStore })
		mem0UserId = form.userId
		mem0CollectionName = form.collectionName
		mem0VectorStoreProvider = form.vectorStoreProvider
		mem0VectorStoreConfig = form.vectorStoreConfigText
		mem0VectorDbPath = form.vectorDbPath
		mem0HistoryDbPath = form.historyDbPath
		mem0HistoryEnabled = form.historyEnabled
		mem0Infer = form.infer
		mem0EmbeddingModel = form.embeddingModel
		mem0EmbeddingBaseUrl = form.embeddingBaseUrl
		mem0EmbeddingApiKey = form.embeddingApiKey
		mem0EmbeddingDims = form.embeddingDimsText
		mem0LlmModel = form.llmModel
		mem0LlmBaseUrl = form.llmBaseUrl
		mem0LlmApiKey = form.llmApiKey
		mem0DuplicateThreshold = form.duplicateThreshold
	}

	function currentMemoryStoreForm(): MemoryStoreForm {
		return {
			userId: mem0UserId,
			collectionName: mem0CollectionName,
			vectorStoreProvider: mem0VectorStoreProvider,
			vectorStoreConfigText: mem0VectorStoreConfig,
			vectorDbPath: mem0VectorDbPath,
			historyDbPath: mem0HistoryDbPath,
			historyEnabled: mem0HistoryEnabled,
			infer: mem0Infer,
			embeddingModel: mem0EmbeddingModel,
			embeddingBaseUrl: mem0EmbeddingBaseUrl,
			embeddingApiKey: mem0EmbeddingApiKey,
			embeddingDimsText: mem0EmbeddingDims,
			llmModel: mem0LlmModel,
			llmBaseUrl: mem0LlmBaseUrl,
			llmApiKey: mem0LlmApiKey,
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
			mcpServers,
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

	function addServer() {
		if (!newName.trim() || !newCommand.trim()) return
		const args = newArgs.trim() ? parseArgs(newArgs) : []
		let env: Record<string, string> | undefined
		if (newEnv.trim()) {
			env = Object.fromEntries(
				newEnv.trim().split("\n").filter(Boolean).map((line) => {
					const [k, ...rest] = line.split("=")
					return [k.trim(), rest.join("=").trim()]
				})
			)
		}
		mcpServers = [...mcpServers, { name: newName.trim(), command: newCommand.trim(), args, env }]
		newName = ""
		newCommand = ""
		newArgs = ""
		newEnv = ""
	}

	function removeServer(i: number) {
		mcpServers = mcpServers.filter((_, idx) => idx !== i)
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
			</section>

			<section>
				<h3>User Preferences</h3>
				<label>
					<span>Context size (tokens) — 0 to disable compaction</span>
					<input bind:value={contextSize} type="number" min="0" step="1024" placeholder="0" />
				</label>
				<label>
					<span>Workspace — path the LLM treats as @/ (defaults to ~/.assistant)</span>
					<input bind:value={workspace} type="text" placeholder="~/.assistant" />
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
						<input bind:value={memoryContextTimeoutMs} type="number" min="100" max="8000" step="100" />
					</label>
				</div>
				<div class="grid-fields">
					<label>
						<span>Mem0 user ID</span>
						<input bind:value={mem0UserId} type="text" placeholder="assistant" />
					</label>
					<label>
						<span>Collection</span>
						<input bind:value={mem0CollectionName} type="text" placeholder="assistant_memories" />
					</label>
					<label>
						<span>Vector store</span>
						<input bind:value={mem0VectorStoreProvider} type="text" placeholder="pgvector" />
					</label>
					<label>
						<span>Duplicate threshold</span>
						<input bind:value={mem0DuplicateThreshold} type="number" min="0" max="1" step="0.01" />
					</label>
					{#if mem0VectorStoreProvider.trim().toLowerCase() === "memory"}
						<label>
							<span>Vector DB path</span>
							<input bind:value={mem0VectorDbPath} type="text" placeholder="~/.assistant/mem0-vectors.db" />
						</label>
					{/if}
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
					<label>
						<span>LLM model</span>
						<input bind:value={mem0LlmModel} type="text" placeholder={defaultModel || "gpt-5-mini"} />
					</label>
					<label>
						<span>LLM base URL</span>
						<input bind:value={mem0LlmBaseUrl} type="text" placeholder={llmBaseUrl || "https://api.openai.com/v1"} />
					</label>
					<label>
						<span>LLM API key</span>
						<input bind:value={mem0LlmApiKey} type="password" placeholder="same as app LLM" />
					</label>
					<label class="checkbox-row">
						<input bind:checked={mem0Infer} type="checkbox" />
						<span>Let Mem0 infer memories from raw messages</span>
					</label>
					<label class="checkbox-row">
						<input bind:checked={mem0HistoryEnabled} type="checkbox" />
						<span>Store Mem0 history</span>
					</label>
					{#if mem0HistoryEnabled}
						<label>
							<span>History DB path</span>
							<input bind:value={mem0HistoryDbPath} type="text" placeholder="~/.assistant/mem0-history.db" />
						</label>
					{/if}
				</div>
				<details class="add-server">
					<summary>Advanced vector config</summary>
					<label>
						<span>Vector store config JSON</span>
						<textarea bind:value={mem0VectorStoreConfig} rows="5" placeholder={mem0VectorStoreConfigPlaceholder}></textarea>
					</label>
				</details>
			</section>

			<section>
				<h3>MCP Servers</h3>

				{#if mcpServers.length > 0}
					<ul class="server-list">
						{#each mcpServers as srv, i}
							<li>
								<div class="srv-info">
									<span class="srv-name">{srv.name}</span>
									<span class="srv-cmd">{srv.command}{srv.args?.length ? " " + srv.args.join(" ") : ""}</span>
								</div>
								<button class="remove-btn" onclick={() => removeServer(i)}>✕</button>
							</li>
						{/each}
					</ul>
				{:else}
					<p class="empty">No MCP servers configured.</p>
				{/if}

				<details class="add-server">
					<summary>Add server</summary>
					<div class="add-fields">
						<label>
							<span>Name</span>
							<input bind:value={newName} placeholder="filesystem" />
						</label>
						<label>
							<span>Command</span>
							<input bind:value={newCommand} placeholder="npx @modelcontextprotocol/server-filesystem" />
						</label>
						<label>
							<span>Args (space-separated)</span>
							<input bind:value={newArgs} placeholder="/home/user/docs" />
						</label>
						<label>
							<span>Env vars (KEY=value, one per line)</span>
							<textarea bind:value={newEnv} rows="3" placeholder="API_KEY=abc123"></textarea>
						</label>
						<button
							onclick={addServer}
							disabled={!newName.trim() || !newCommand.trim()}
						>Add</button>
					</div>
				</details>
			</section>

			{#if error}
				<p class="error">{error}</p>
			{/if}

			<div class="actions">
				<button class="secondary" onclick={() => (open = false)}>Cancel</button>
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

	@media (max-width: 560px) {
		.grid-fields {
			grid-template-columns: 1fr;
		}
	}

	.server-list {
		list-style: none;
		margin: 0;
		padding: 0;
		display: flex;
		flex-direction: column;
		gap: 0.35rem;
	}

	.server-list li {
		display: flex;
		align-items: center;
		justify-content: space-between;
		background: var(--bg);
		border: 1px solid var(--border);
		border-radius: 4px;
		padding: 0.4rem 0.6rem;
		gap: 0.5rem;
	}

	.srv-info { display: flex; flex-direction: column; gap: 0.1rem; min-width: 0; }
	.srv-name { font-size: 0.8rem; font-weight: bold; }
	.srv-cmd  { font-size: 0.7rem; color: var(--muted); font-family: monospace; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }

	.remove-btn {
		background: none;
		border: none;
		color: var(--muted);
		cursor: pointer;
		padding: 0.1rem 0.3rem;
		font-size: 0.9rem;
		border-radius: 3px;
		flex-shrink: 0;
	}
	.remove-btn:hover { color: var(--error); }

	.empty { font-size: 0.8rem; color: var(--muted); margin: 0; font-style: italic; }

	details.add-server { border: 1px solid var(--border); border-radius: 4px; }

	details summary {
		padding: 0.5rem 0.7rem;
		font-size: 0.9rem;
		cursor: pointer;
		color: var(--muted);
		user-select: none;
	}

	details summary:hover { color: var(--text); }

	.add-fields {
		display: flex;
		flex-direction: column;
		gap: 0.6rem;
		padding: 0.7rem;
		border-top: 1px solid var(--border);
	}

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

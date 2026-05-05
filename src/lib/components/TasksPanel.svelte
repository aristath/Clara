<script lang="ts">
	import { onMount } from "svelte"
	import type { TaskDefinition, TaskOutputType, TaskType } from "$lib/types/task-pipeline"

	let tasks = $state<TaskDefinition[]>([])
	let selectedId = $state<string | null>(null)
	let draft = $state<TaskDefinition | null>(null)
	let loading = $state(false)
	let saving = $state(false)
	let creating = $state(false)
	let errorText = $state("")

	const selected = $derived(selectedId ? tasks.find((task) => task.id === selectedId) ?? null : null)
	const dirty = $derived(Boolean(draft && selected && JSON.stringify(draft) !== JSON.stringify(selected)))

	onMount(() => {
		void loadTasks()
	})

	function cloneTask(task: TaskDefinition): TaskDefinition {
		return JSON.parse(JSON.stringify(task)) as TaskDefinition
	}

	async function readError(res: Response): Promise<string> {
		try {
			const body = await res.json()
			return typeof body.message === "string" ? body.message : res.statusText
		} catch {
			return res.statusText
		}
	}

	async function loadTasks() {
		loading = true
		errorText = ""
		try {
			const res = await fetch("/api/tasks")
			if (!res.ok) throw new Error(await readError(res))
			tasks = await res.json()
			if (selectedId && !tasks.some((task) => task.id === selectedId)) selectedId = null
			if (!selectedId && tasks[0]) selectTask(tasks[0].id)
		} catch (err: unknown) {
			errorText = err instanceof Error ? err.message : String(err)
		} finally {
			loading = false
		}
	}

	function selectTask(id: string) {
		const task = tasks.find((item) => item.id === id)
		if (!task) return
		selectedId = id
		draft = cloneTask(task)
		errorText = ""
	}

	async function createTask() {
		creating = true
		errorText = ""
		try {
			const res = await fetch("/api/tasks", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ name: "New Task" }),
			})
			if (!res.ok) throw new Error(await readError(res))
			const task: TaskDefinition = await res.json()
			tasks = [...tasks, task].sort((a, b) => a.name.localeCompare(b.name))
			selectTask(task.id)
		} catch (err: unknown) {
			errorText = err instanceof Error ? err.message : String(err)
		} finally {
			creating = false
		}
	}

	async function saveTask() {
		if (!draft) return
		saving = true
		errorText = ""
		try {
			const res = await fetch(`/api/tasks/${encodeURIComponent(draft.id)}`, {
				method: "PUT",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify(draft),
			})
			if (!res.ok) throw new Error(await readError(res))
			const saved: TaskDefinition = await res.json()
			tasks = tasks.map((task) => task.id === saved.id ? saved : task).sort((a, b) => a.name.localeCompare(b.name))
			selectTask(saved.id)
		} catch (err: unknown) {
			errorText = err instanceof Error ? err.message : String(err)
		} finally {
			saving = false
		}
	}

	async function deleteTask() {
		if (!draft) return
		if (!confirm(`Delete task "${draft.name}"?`)) return
		saving = true
		errorText = ""
		try {
			const res = await fetch(`/api/tasks/${encodeURIComponent(draft.id)}`, { method: "DELETE" })
			if (!res.ok) throw new Error(await readError(res))
			tasks = tasks.filter((task) => task.id !== draft?.id)
			selectedId = null
			draft = null
			if (tasks[0]) selectTask(tasks[0].id)
		} catch (err: unknown) {
			errorText = err instanceof Error ? err.message : String(err)
		} finally {
			saving = false
		}
	}

	function resetDraft() {
		if (!selected) return
		draft = cloneTask(selected)
		errorText = ""
	}

	function setField<K extends keyof TaskDefinition>(field: K, value: TaskDefinition[K]) {
		if (!draft) return
		draft = { ...draft, [field]: value }
	}

	function defaultConfig(type: TaskType, previous: TaskDefinition["config"] | null = null): TaskDefinition["config"] {
		if (type === "shell") {
			return { command: "command" in (previous ?? {}) ? String((previous as { command?: string }).command ?? "") : "" }
		}
		return {
			prompt: "prompt" in (previous ?? {}) ? String((previous as { prompt?: string }).prompt ?? "") : "",
			outputType: "text",
		}
	}

	function setType(type: TaskType) {
		if (!draft) return
		draft = { ...draft, type, config: defaultConfig(type, draft.config) }
	}

	function setOutputType(outputType: TaskOutputType) {
		if (!draft || !("prompt" in draft.config)) return
		draft = { ...draft, config: { ...draft.config, outputType } }
	}

	function setPrompt(prompt: string) {
		if (!draft || !("prompt" in draft.config)) return
		draft = { ...draft, config: { ...draft.config, prompt } }
	}

	function setCommand(command: string) {
		if (!draft || !("command" in draft.config)) return
		draft = { ...draft, config: { ...draft.config, command } }
	}

	function setCwd(cwd: string) {
		if (!draft || !("command" in draft.config)) return
		const next = cwd.trim() ? { ...draft.config, cwd } : { command: draft.config.command }
		draft = { ...draft, config: next }
	}
</script>

<section class="definitions-panel">
	<div class="definitions-head">
		<div>
			<h1>Tasks</h1>
			<span>{tasks.length} configured</span>
		</div>
		<div class="head-actions">
			<button onclick={loadTasks} disabled={loading}>{loading ? "loading" : "refresh"}</button>
			<button onclick={createTask} disabled={creating}>{creating ? "creating" : "new task"}</button>
		</div>
	</div>

	{#if errorText}
		<div class="error-banner">{errorText}</div>
	{/if}

	<div class="definitions-grid">
		<aside class="definition-list" aria-label="Tasks">
			{#each tasks as task (task.id)}
				<button class:selected={task.id === selectedId} onclick={() => selectTask(task.id)}>
					<span>{task.name}</span>
					<small>{task.id} · {task.type}</small>
				</button>
			{/each}
			{#if !loading && tasks.length === 0}
				<div class="empty">no tasks yet</div>
			{/if}
		</aside>

		<div class="definition-editor">
			{#if draft}
				<div class="editor-toolbar">
					<strong>{draft.id}</strong>
					<div>
						<button onclick={resetDraft} disabled={!dirty || saving}>reset</button>
						<button class="danger" onclick={deleteTask} disabled={saving}>delete</button>
						<button onclick={saveTask} disabled={!dirty || saving}>{saving ? "saving" : "save"}</button>
					</div>
				</div>

				<label>
					<span>Name</span>
					<input value={draft.name} oninput={(event) => setField("name", event.currentTarget.value)} />
				</label>

				<label>
					<span>Description</span>
					<input value={draft.description ?? ""} oninput={(event) => setField("description", event.currentTarget.value || undefined)} />
				</label>

				<div class="form-row">
					<label>
						<span>Type</span>
						<select value={draft.type} onchange={(event) => setType(event.currentTarget.value as TaskType)}>
							<option value="prompt">prompt</option>
							<option value="magi">magi</option>
							<option value="shell">shell</option>
						</select>
					</label>
					<label>
						<span>Timeout</span>
						<input type="number" min="0" max="3600" value={draft.timeout} oninput={(event) => setField("timeout", Number(event.currentTarget.value) || 0)} />
					</label>
				</div>

				{#if "prompt" in draft.config}
					<div class="form-row">
						<label>
							<span>Output</span>
							<select value={draft.config.outputType ?? "text"} onchange={(event) => setOutputType(event.currentTarget.value as TaskOutputType)}>
								<option value="text">text</option>
								<option value="json">json</option>
							</select>
						</label>
					</div>
					<label class="textarea-label">
						<span>Prompt</span>
						<textarea value={draft.config.prompt} oninput={(event) => setPrompt(event.currentTarget.value)}></textarea>
					</label>
				{:else}
					<label class="textarea-label">
						<span>Command</span>
						<textarea class="command-textarea" value={draft.config.command} oninput={(event) => setCommand(event.currentTarget.value)}></textarea>
					</label>
					<label>
						<span>Working Directory</span>
						<input value={draft.config.cwd ?? ""} oninput={(event) => setCwd(event.currentTarget.value)} />
					</label>
				{/if}
			{:else}
				<div class="empty editor-empty">select or create a task</div>
			{/if}
		</div>
	</div>
</section>

<style>
	.definitions-panel {
		display: flex;
		flex-direction: column;
		height: 100%;
		min-height: 0;
		background: var(--surface);
	}

	.definitions-head,
	.editor-toolbar {
		display: flex;
		align-items: center;
		justify-content: space-between;
		gap: 1rem;
	}

	.definitions-head {
		padding: 0.75rem;
		border-bottom: 1px solid var(--border);
	}

	h1 {
		font-size: 1rem;
		font-weight: bold;
		letter-spacing: 0.08em;
		text-transform: uppercase;
	}

	.definitions-head span,
	label span,
	small {
		color: var(--muted);
		font-size: 0.75rem;
	}

	.head-actions,
	.editor-toolbar div {
		display: flex;
		gap: 0.45rem;
	}

	button,
	input,
	select,
	textarea {
		border: 1px solid var(--border);
		border-radius: 6px;
		background: #101610;
		color: var(--text);
		font-family: monospace;
	}

	button {
		cursor: pointer;
		padding: 0.35rem 0.55rem;
	}

	button:hover:not(:disabled) {
		border-color: #33ff33;
	}

	button:disabled {
		cursor: default;
		opacity: 0.45;
	}

	button.danger {
		color: #ff9a9a;
		border-color: #5a2525;
	}

	.error-banner {
		padding: 0.65rem 0.75rem;
		border-bottom: 1px solid #5a2525;
		color: #ff9a9a;
		font-family: monospace;
	}

	.definitions-grid {
		display: grid;
		grid-template-columns: minmax(180px, 260px) minmax(0, 1fr);
		flex: 1;
		min-height: 0;
	}

	.definition-list {
		min-height: 0;
		overflow-y: auto;
		border-right: 1px solid var(--border);
		padding: 0.5rem;
	}

	.definition-list button {
		display: grid;
		gap: 0.2rem;
		width: 100%;
		margin-bottom: 0.3rem;
		padding: 0.55rem;
		text-align: left;
	}

	.definition-list button.selected {
		border-color: #78d381;
		background: #17251b;
	}

	.definition-list span {
		overflow: hidden;
		text-overflow: ellipsis;
		white-space: nowrap;
	}

	.definition-editor {
		display: flex;
		flex-direction: column;
		gap: 0.75rem;
		min-width: 0;
		min-height: 0;
		overflow-y: auto;
		padding: 0.75rem;
	}

	.editor-toolbar {
		padding-bottom: 0.25rem;
		border-bottom: 1px solid var(--border);
	}

	label {
		display: grid;
		gap: 0.35rem;
	}

	input,
	select,
	textarea {
		width: 100%;
		padding: 0.45rem 0.55rem;
	}

	textarea {
		min-height: 320px;
		resize: vertical;
		line-height: 1.45;
	}

	.command-textarea {
		min-height: 180px;
	}

	.form-row {
		display: grid;
		grid-template-columns: repeat(auto-fit, minmax(160px, 1fr));
		gap: 0.75rem;
	}

	.empty {
		padding: 1rem;
		color: #5f6f5f;
		font-family: monospace;
		text-align: center;
	}

	.editor-empty {
		margin: auto;
	}

	@media (max-width: 760px) {
		.definitions-grid {
			grid-template-columns: 1fr;
		}

		.definition-list {
			max-height: 220px;
			border-right: 0;
			border-bottom: 1px solid var(--border);
		}
	}
</style>

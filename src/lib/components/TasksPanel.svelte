<script lang="ts">
	import { onMount, tick } from "svelte"
	import type { TaskDefinition } from "$lib/types/task"
	import type { ExecutionEvent } from "$lib/server/tasks/execution-engine"
	import { normalizeRunMode, type RunMode } from "$lib/run-mode"
	import { magiStore } from "$lib/store/magi"

	type TaskPayload = TaskDefinition & { markdown: string }

	let tasks = $state<TaskDefinition[]>([])
	let selectedId = $state<string | null>(null)
	let draft = $state<TaskDefinition | null>(null)
	let draftMarkdown = $state("")
	let savedMarkdown = $state("")
	let loading = $state(false)
	let loadingTask = $state(false)
	let saving = $state(false)
	let creating = $state(false)
	let errorText = $state("")
	let lintText = $state("")
	type RunStatus = "idle" | "running" | "done" | "error"
	let runStatus = $state<RunStatus>("idle")
	let runError = $state("")
	let runLog = $state<string[]>([])
	let liveOutput = $state("")
	let runLogEl = $state<HTMLElement | null>(null)
	let liveEl = $state<HTMLElement | null>(null)
	let reconnectAbort: AbortController | null = null
	let runStreamSeq = 0
	const RUN_MODE_KEY = "assistant.taskRunMode"
	let runMode = $state<RunMode>(
		typeof localStorage !== "undefined"
			? normalizeRunMode(localStorage.getItem(RUN_MODE_KEY))
			: "balanced",
	)

	const dirty = $derived(Boolean(draft && draftMarkdown !== savedMarkdown))

	onMount(() => {
		void loadAll()
		return () => {
			reconnectAbort?.abort()
			runStreamSeq++
		}
	})

	$effect(() => {
		if (typeof localStorage !== "undefined") localStorage.setItem(RUN_MODE_KEY, runMode)
	})

	$effect(() => {
		runLog.length
		liveOutput.length
		void scrollRunOutput()
	})

	async function readError(res: Response): Promise<string> {
		try {
			const body = await res.json()
			return typeof body.message === "string" ? body.message : res.statusText
		} catch {
			return res.statusText
		}
	}

	function resetRunState() {
		reconnectAbort?.abort()
		reconnectAbort = null
		runStreamSeq++
		lintText = ""
		runError = ""
		runLog = []
		liveOutput = ""
		runStatus = "idle"
	}

	async function loadAll() {
		loading = true
		errorText = ""
		try {
			const taskRes = await fetch("/api/tasks")
			if (!taskRes.ok) throw new Error(await readError(taskRes))
			tasks = await taskRes.json()
			if (selectedId && !tasks.some((task) => task.id === selectedId)) selectedId = null
			if (!selectedId && tasks[0]) void selectTask(tasks[0].id)
		} catch (err: unknown) {
			errorText = err instanceof Error ? err.message : String(err)
		} finally {
			loading = false
		}
	}

	async function selectTask(id: string) {
		const task = tasks.find((item) => item.id === id)
		if (!task) return
		selectedId = id
		draft = task
		draftMarkdown = ""
		savedMarkdown = ""
		errorText = ""
		resetRunState()
		loadingTask = true
		try {
			const res = await fetch(`/api/tasks/${encodeURIComponent(id)}`)
				if (!res.ok) throw new Error(await readError(res))
				const payload: TaskPayload = await res.json()
				if (selectedId !== id || draftMarkdown || savedMarkdown) return
				draft = payload
				draftMarkdown = payload.markdown
				savedMarkdown = payload.markdown
				void reconnectRun(id)
		} catch (err: unknown) {
			errorText = err instanceof Error ? err.message : String(err)
		} finally {
			if (selectedId === id) loadingTask = false
		}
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
			const task: TaskPayload = await res.json()
			tasks = [...tasks, task].sort((a, b) => a.name.localeCompare(b.name))
			resetRunState()
			draft = task
			draftMarkdown = task.markdown
			savedMarkdown = task.markdown
			selectedId = task.id
			loadingTask = false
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
		lintText = ""
		try {
			const res = await fetch(`/api/tasks/${encodeURIComponent(draft.id)}`, {
				method: "PUT",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ markdown: draftMarkdown }),
			})
			if (!res.ok) throw new Error(await readError(res))
			const saved: TaskPayload = await res.json()
			tasks = tasks.map((task) => task.id === saved.id ? saved : task).sort((a, b) => a.name.localeCompare(b.name))
			draft = saved
			draftMarkdown = saved.markdown
			savedMarkdown = saved.markdown
			selectedId = saved.id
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
			draftMarkdown = ""
			savedMarkdown = ""
			if (tasks[0]) void selectTask(tasks[0].id)
		} catch (err: unknown) {
			errorText = err instanceof Error ? err.message : String(err)
		} finally {
			saving = false
		}
	}

	async function validateTask() {
		if (!draft) return
		errorText = ""
		lintText = ""
		if (dirty) {
			lintText = "Save before checking references."
			return
		}
		try {
			const res = await fetch(`/api/tasks/${encodeURIComponent(draft.id)}/validate`)
			if (!res.ok) throw new Error(await readError(res))
			const result = await res.json() as { ok: boolean; errors: string[]; warnings: string[] }
			lintText = result.ok
				? (result.warnings.length ? result.warnings.join("; ") : "ok")
				: result.errors.join("; ")
		} catch (err: unknown) {
			errorText = err instanceof Error ? err.message : String(err)
		}
	}

	async function stopTask() {
		if (!draft) return
		await fetch(`/api/tasks/${encodeURIComponent(draft.id)}/run`, { method: "DELETE" })
		appendRunLog("-- cancelled --")
		runStatus = "done"
	}

	async function runTask() {
		if (!draft) return
		if (dirty) {
			errorText = "Save before running."
			return
		}
		runStatus = "running"
		runError = ""
		runLog = []
		liveOutput = ""
		reconnectAbort?.abort()
		reconnectAbort = null
		runStreamSeq++
		try {
			const res = await fetch(`/api/tasks/${encodeURIComponent(draft.id)}/run`, {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ mode: runMode }),
			})
			if (!res.ok) throw new Error(await readError(res))
			if (!res.body) throw new Error("Empty response")
			await readRunStream(res.body)
		} catch (err: unknown) {
			runStatus = "error"
			runError = err instanceof Error ? err.message : String(err)
		}
	}

	async function reconnectRun(id: string) {
		reconnectAbort?.abort()
		const seq = ++runStreamSeq
		const controller = new AbortController()
		reconnectAbort = controller
		try {
			const res = await fetch(`/api/tasks/${encodeURIComponent(id)}/run`, { signal: controller.signal })
			if (seq !== runStreamSeq || selectedId !== id) return
			if (res.status === 204) return
			if (!res.ok) throw new Error(await readError(res))
			if (!res.body) return
			runStatus = "running"
			runError = ""
			runLog = []
			liveOutput = ""
			await readRunStream(res.body)
		} catch (err: unknown) {
			if (err instanceof DOMException && err.name === "AbortError") return
			if (seq !== runStreamSeq || selectedId !== id) return
			runStatus = "error"
			runError = err instanceof Error ? err.message : String(err)
		} finally {
			if (reconnectAbort === controller) reconnectAbort = null
		}
	}

	async function readRunStream(body: ReadableStream<Uint8Array>) {
		const reader = body.getReader()
		const decoder = new TextDecoder()
		let buffer = ""
		while (true) {
			const { done, value } = await reader.read()
			if (done) break
			buffer += decoder.decode(value, { stream: true })
			const lines = buffer.split("\n")
			buffer = lines.pop() ?? ""
			for (const line of lines) {
				if (!line.startsWith("data: ")) continue
				try { handleRunEvent(JSON.parse(line.slice(6))) } catch {}
			}
		}
	}

	function appendRunLog(line: string) {
		runLog = [...runLog, line]
	}

	async function scrollRunOutput() {
		await tick()
		if (runLogEl) runLogEl.scrollTop = runLogEl.scrollHeight
		if (liveEl) liveEl.scrollTop = liveEl.scrollHeight
	}

	function handleRunEvent(event: ExecutionEvent | { type: "error"; error: string } | { type: "registry:truncated"; dropped: number }) {
		switch (event.type) {
			case "registry:truncated":
				appendRunLog(`! ${event.dropped} earlier event${event.dropped === 1 ? "" : "s"} dropped before reconnect`)
				break
			case "node:start":
				appendRunLog(`> ${event.label}`)
				liveOutput = ""
				break
			case "node:waiting":
				appendRunLog(`... ${event.label}: waiting for agent idle`)
				break
			case "node:token":
				liveOutput += event.text
				break
			case "node:complete":
				appendRunLog(`✓ ${event.label}`)
				break
			case "node:warn":
				appendRunLog(`! ${event.label}: ${event.warning}`)
				break
			case "node:error":
				appendRunLog(`✗ ${event.label}`)
				runError = event.error
				break
			case "magi:output":
				magiStore.set({ stepId: event.id, label: event.label, output: event.output, timestamp: new Date().toISOString() })
				break
			case "done":
				runStatus = runError ? "error" : "done"
				appendRunLog("-- done --")
				break
			case "error":
				runStatus = "error"
				runError = event.error
				break
		}
	}

	function resetDraft() {
		if (!draft) return
		draftMarkdown = savedMarkdown
		errorText = ""
		lintText = ""
	}
</script>

<section class="definitions-panel">
	<div class="definitions-head">
		<div>
			<h1>Tasks</h1>
			<span>{tasks.length} configured</span>
		</div>
		<div class="head-actions">
			<button onclick={loadAll} disabled={loading}>{loading ? "loading" : "refresh"}</button>
			<button onclick={createTask} disabled={creating}>{creating ? "creating" : "new task"}</button>
		</div>
	</div>

	{#if errorText}
		<div class="error-banner">{errorText}</div>
	{/if}
	{#if lintText}
		<div class="lint-banner">{lintText}</div>
	{/if}

	<div class="definitions-grid">
		<aside class="definition-list" aria-label="Tasks">
			{#each tasks as task (task.id)}
				<button class:selected={task.id === selectedId} onclick={() => void selectTask(task.id)}>
					<span>{task.name}</span>
					<small>{task.id} · {task.enabled ? "enabled" : "disabled"}</small>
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
						{#if runStatus === "running"}
							<button class="danger" onclick={stopTask}>stop</button>
						{:else}
							<label class="run-mode">
								<span>mode</span>
								<select bind:value={runMode}>
									<option value="fast">fast</option>
									<option value="balanced">balanced</option>
									<option value="deep">deep</option>
								</select>
							</label>
								<button onclick={validateTask} disabled={saving || loadingTask}>check</button>
								<button onclick={runTask} disabled={saving || loadingTask}>run</button>
							{/if}
							<button onclick={resetDraft} disabled={!dirty || saving}>reset</button>
							<button class="danger" onclick={deleteTask} disabled={saving || loadingTask}>delete</button>
							<button onclick={saveTask} disabled={!dirty || saving || loadingTask}>{saving ? "saving" : "save"}</button>
					</div>
				</div>
				{#if runStatus === "error" && runError}
					<div class="error-banner">error: {runError}</div>
				{/if}
				{#if runStatus === "done"}
					<div class="lint-banner">run complete</div>
				{/if}
				{#if loadingTask}
					<div class="lint-banner">loading task source</div>
				{/if}

				<label class="textarea-label">
					<span>Task Markdown</span>
					<textarea value={draftMarkdown} spellcheck="false" disabled={loadingTask} oninput={(event) => { draftMarkdown = event.currentTarget.value; lintText = "" }}></textarea>
				</label>
				{#if runLog.length}
					<div class="run-log" bind:this={runLogEl}>
						{#each runLog as line}
							<div>{line}</div>
						{/each}
					</div>
				{/if}
				{#if runStatus === "running" || liveOutput}
					<div class="live-output" bind:this={liveEl}>
						<pre>{liveOutput || " "}</pre>
					</div>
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
		align-items: center;
		gap: 0.45rem;
	}

	.run-mode {
		display: flex;
		align-items: center;
		gap: 0.35rem;
	}

	.run-mode select {
		width: auto;
		min-width: 96px;
	}

	button,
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

	.error-banner,
	.lint-banner {
		padding: 0.65rem 0.75rem;
		border-bottom: 1px solid #5a2525;
		color: #ff9a9a;
		font-family: monospace;
	}

	.lint-banner {
		border-bottom-color: #3a4a1a;
		color: #d8d88a;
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

	select,
	textarea {
		width: 100%;
		padding: 0.45rem 0.55rem;
	}

	textarea {
		min-height: 360px;
		resize: vertical;
		line-height: 1.45;
	}

	.run-log,
	.live-output {
		border: 1px solid var(--border);
		border-radius: 6px;
		background: #101610;
		font-family: monospace;
	}

	.run-log {
		max-height: 180px;
		overflow: auto;
		color: #9fd69f;
		padding: 0.55rem;
	}

	.run-log div + div {
		margin-top: 0.2rem;
	}

	.live-output {
		max-height: 240px;
		overflow: auto;
		padding: 0.65rem;
	}

	.live-output pre {
		margin: 0;
		white-space: pre-wrap;
		word-break: break-word;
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

<script lang="ts">
	import { onMount, tick } from "svelte"
	import { errorMessage, isAbortError } from "$lib/errors"
	import MarkdownCodeEditor from "$lib/components/MarkdownCodeEditor.svelte"
	import type { TaskDefinition } from "$lib/types/task"
	import { normalizeRunMode, type RunMode } from "$lib/run-mode"
	import { magiStore } from "$lib/store/magi"
	import {
		applyTaskRunEvent,
		initialTaskRunViewState,
		parseTaskRunStreamLine,
		type TaskRunStatus,
	} from "$lib/task-run-view"

	type TaskPayload = TaskDefinition & { markdown: string }

	let tasks = $state<TaskDefinition[]>([])
	let selectedId = $state<string | null>(null)
	let loadedTask = $state<TaskPayload | null>(null)
	let draftMarkdown = $state("")
	let loading = $state(false)
	let loadingTask = $state(false)
	let saving = $state(false)
	let creating = $state(false)
	let errorText = $state("")
	let lintText = $state("")
	let runStatus = $state<TaskRunStatus>("idle")
	let runError = $state("")
	let runLog = $state<string[]>([])
	let liveOutput = $state("")
	let runLogEl = $state<HTMLElement | null>(null)
	let liveEl = $state<HTMLElement | null>(null)
	let taskLoadAbort: AbortController | null = null
	let reconnectAbort: AbortController | null = null
	let runStreamSeq = 0
	const RUN_MODE_KEY = "assistant.taskRunMode"
	let runMode = $state<RunMode>(
		typeof localStorage !== "undefined"
			? normalizeRunMode(localStorage.getItem(RUN_MODE_KEY))
			: "balanced",
	)

	const dirty = $derived(Boolean(loadedTask && draftMarkdown !== loadedTask.markdown))

	onMount(() => {
		void loadAll()
		return () => {
			taskLoadAbort?.abort()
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
		setRunView(initialTaskRunViewState())
	}

	async function loadAll() {
		loading = true
		errorText = ""
		try {
			const taskRes = await fetch("/api/tasks")
			if (!taskRes.ok) throw new Error(await readError(taskRes))
			tasks = await taskRes.json()
			const selectedStillExists = selectedId ? tasks.some((task) => task.id === selectedId) : false
			if (selectedId && !selectedStillExists) clearLoadedTask()
			if (selectedStillExists && selectedId && loadedTask?.id !== selectedId) void selectTask(selectedId)
			if (!selectedStillExists && tasks[0]) void selectTask(tasks[0].id)
		} catch (err: unknown) {
			errorText = errorMessage(err)
		} finally {
			loading = false
		}
	}

	function clearLoadedTask() {
		taskLoadAbort?.abort()
		taskLoadAbort = null
		selectedId = null
		loadedTask = null
		draftMarkdown = ""
		loadingTask = false
	}

	async function selectTask(id: string) {
		const task = tasks.find((item) => item.id === id)
		if (!task) return
		if (loadedTask?.id === id) return
		if (dirty && loadedTask && !confirm(`Discard unsaved changes to "${loadedTask.name}"?`)) return
		taskLoadAbort?.abort()
		const controller = new AbortController()
		taskLoadAbort = controller
		selectedId = id
		loadedTask = null
		draftMarkdown = ""
		errorText = ""
		resetRunState()
		loadingTask = true
		try {
			const res = await fetch(`/api/tasks/${encodeURIComponent(id)}`, { signal: controller.signal })
			if (!res.ok) throw new Error(await readError(res))
			const payload: TaskPayload = await res.json()
			if (controller.signal.aborted || selectedId !== id) return
			loadedTask = payload
			draftMarkdown = payload.markdown
			void reconnectRun(id)
		} catch (err: unknown) {
			if (isAbortError(err)) return
			errorText = errorMessage(err)
		} finally {
			if (taskLoadAbort === controller) {
				taskLoadAbort = null
				loadingTask = false
			}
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
			taskLoadAbort?.abort()
			taskLoadAbort = null
			resetRunState()
			selectedId = task.id
			loadedTask = task
			draftMarkdown = task.markdown
			loadingTask = false
		} catch (err: unknown) {
			errorText = errorMessage(err)
		} finally {
			creating = false
		}
	}

	async function saveTask() {
		if (!loadedTask) return
		saving = true
		errorText = ""
		lintText = ""
		try {
			const res = await fetch(`/api/tasks/${encodeURIComponent(loadedTask.id)}`, {
				method: "PUT",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ markdown: draftMarkdown }),
			})
			if (!res.ok) throw new Error(await readError(res))
			const saved: TaskPayload = await res.json()
			tasks = tasks.map((task) => task.id === saved.id ? saved : task).sort((a, b) => a.name.localeCompare(b.name))
			selectedId = saved.id
			loadedTask = saved
			draftMarkdown = saved.markdown
		} catch (err: unknown) {
			errorText = errorMessage(err)
		} finally {
			saving = false
		}
	}

	async function deleteTask() {
		if (!loadedTask) return
		if (!confirm(`Delete task "${loadedTask.name}"?`)) return
		saving = true
		errorText = ""
		try {
			const deletedId = loadedTask.id
			const res = await fetch(`/api/tasks/${encodeURIComponent(deletedId)}`, { method: "DELETE" })
			if (!res.ok) throw new Error(await readError(res))
			tasks = tasks.filter((task) => task.id !== deletedId)
			clearLoadedTask()
			if (tasks[0]) void selectTask(tasks[0].id)
		} catch (err: unknown) {
			errorText = errorMessage(err)
		} finally {
			saving = false
		}
	}

	async function validateTask() {
		if (!loadedTask) return
		errorText = ""
		lintText = ""
		if (dirty) {
			lintText = "Save before checking references."
			return
		}
		try {
			const res = await fetch(`/api/tasks/${encodeURIComponent(loadedTask.id)}/validate`)
			if (!res.ok) throw new Error(await readError(res))
			const result = await res.json() as { ok: boolean; errors: string[]; warnings: string[] }
			lintText = result.ok
				? (result.warnings.length ? result.warnings.join("; ") : "ok")
				: result.errors.join("; ")
		} catch (err: unknown) {
			errorText = errorMessage(err)
		}
	}

	async function stopTask() {
		if (!loadedTask) return
		await fetch(`/api/tasks/${encodeURIComponent(loadedTask.id)}/run`, { method: "DELETE" })
		appendRunLog("-- cancelled --")
		runStatus = "cancelled"
	}

	async function runTask() {
		if (!loadedTask) return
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
			const res = await fetch(`/api/tasks/${encodeURIComponent(loadedTask.id)}/run`, {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ mode: runMode }),
			})
			if (!res.ok) throw new Error(await readError(res))
			if (!res.body) throw new Error("Empty response")
			await readRunStream(res.body)
		} catch (err: unknown) {
			runStatus = "error"
			runError = errorMessage(err)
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
			if (isAbortError(err)) return
			if (seq !== runStreamSeq || selectedId !== id) return
			runStatus = "error"
			runError = errorMessage(err)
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
				handleRunStreamLine(line)
			}
		}
		if (buffer.trim()) handleRunStreamLine(buffer)
	}

	function handleRunStreamLine(rawLine: string) {
		const event = parseTaskRunStreamLine(rawLine)
		if (event) handleRunEvent(event)
	}

	function appendRunLog(line: string) {
		runLog = [...runLog, line]
	}

	async function scrollRunOutput() {
		await tick()
		if (runLogEl) runLogEl.scrollTop = runLogEl.scrollHeight
		if (liveEl) liveEl.scrollTop = liveEl.scrollHeight
	}

	function setRunView(view: ReturnType<typeof initialTaskRunViewState>) {
		runStatus = view.status
		runError = view.error
		runLog = view.log
		liveOutput = view.liveOutput
	}

	function currentRunView() {
		return {
			status: runStatus,
			error: runError,
			log: runLog,
			liveOutput,
		}
	}

	function handleRunEvent(event: Parameters<typeof applyTaskRunEvent>[1]) {
		const result = applyTaskRunEvent(currentRunView(), event)
		setRunView(result.state)
		if (result.effect?.magiOutput) magiStore.set(result.effect.magiOutput)
	}

	function resetDraft() {
		if (!loadedTask) return
		draftMarkdown = loadedTask.markdown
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
			{#if loadedTask}
				<div class="editor-toolbar">
					<strong>{loadedTask.id}</strong>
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
					<MarkdownCodeEditor
						bind:value={draftMarkdown}
						documentId={loadedTask.id}
						disabled={loadingTask}
						ariaLabel="Task Markdown"
						onChange={() => { lintText = "" }}
					/>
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
			{:else if loadingTask}
				<div class="lint-banner">loading task source</div>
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
	select {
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

	select {
		width: 100%;
		padding: 0.45rem 0.55rem;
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

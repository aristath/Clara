<script lang="ts">
	import { onMount, tick } from "svelte"
	import type { PipelineDefinition, TaskDefinition } from "$lib/types/task-pipeline"
	import type { ExecutionEvent } from "$lib/server/executor"
	import { normalizeRunMode, type RunMode } from "$lib/run-mode"
	import { magiStore } from "$lib/store/magi"

	type PipelinePayload = PipelineDefinition & { markdown: string }

	let pipelines = $state<PipelineDefinition[]>([])
	let tasks = $state<TaskDefinition[]>([])
	let selectedId = $state<string | null>(null)
	let draft = $state<PipelineDefinition | null>(null)
	let draftMarkdown = $state("")
	let savedMarkdown = $state("")
	let loading = $state(false)
	let loadingPipeline = $state(false)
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
	const RUN_MODE_KEY = "assistant.pipelineRunMode"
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
			const [pipelineRes, taskRes] = await Promise.all([
				fetch("/api/pipelines"),
				fetch("/api/tasks"),
			])
			if (!pipelineRes.ok) throw new Error(await readError(pipelineRes))
			if (!taskRes.ok) throw new Error(await readError(taskRes))
			pipelines = await pipelineRes.json()
			tasks = await taskRes.json()
			if (selectedId && !pipelines.some((pipeline) => pipeline.id === selectedId)) selectedId = null
			if (!selectedId && pipelines[0]) void selectPipeline(pipelines[0].id)
		} catch (err: unknown) {
			errorText = err instanceof Error ? err.message : String(err)
		} finally {
			loading = false
		}
	}

	async function selectPipeline(id: string) {
		const pipeline = pipelines.find((item) => item.id === id)
		if (!pipeline) return
		selectedId = id
		draft = pipeline
		draftMarkdown = ""
		savedMarkdown = ""
		errorText = ""
		resetRunState()
		loadingPipeline = true
		try {
			const res = await fetch(`/api/pipelines/${encodeURIComponent(id)}`)
				if (!res.ok) throw new Error(await readError(res))
				const payload: PipelinePayload = await res.json()
				if (selectedId !== id || draftMarkdown || savedMarkdown) return
				draft = payload
				draftMarkdown = payload.markdown
				savedMarkdown = payload.markdown
				void reconnectRun(id)
		} catch (err: unknown) {
			errorText = err instanceof Error ? err.message : String(err)
		} finally {
			if (selectedId === id) loadingPipeline = false
		}
	}

	async function createPipeline() {
		creating = true
		errorText = ""
		try {
			const res = await fetch("/api/pipelines", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ name: "New Pipeline" }),
			})
			if (!res.ok) throw new Error(await readError(res))
			const pipeline: PipelinePayload = await res.json()
			pipelines = [...pipelines, pipeline].sort((a, b) => a.name.localeCompare(b.name))
			resetRunState()
			draft = pipeline
			draftMarkdown = pipeline.markdown
			savedMarkdown = pipeline.markdown
			selectedId = pipeline.id
			loadingPipeline = false
		} catch (err: unknown) {
			errorText = err instanceof Error ? err.message : String(err)
		} finally {
			creating = false
		}
	}

	async function savePipeline() {
		if (!draft) return
		saving = true
		errorText = ""
		lintText = ""
		try {
			const res = await fetch(`/api/pipelines/${encodeURIComponent(draft.id)}`, {
				method: "PUT",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ markdown: draftMarkdown }),
			})
			if (!res.ok) throw new Error(await readError(res))
			const saved: PipelinePayload = await res.json()
			pipelines = pipelines.map((pipeline) => pipeline.id === saved.id ? saved : pipeline).sort((a, b) => a.name.localeCompare(b.name))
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

	async function deletePipeline() {
		if (!draft) return
		if (!confirm(`Delete pipeline "${draft.name}"?`)) return
		saving = true
		errorText = ""
		try {
			const res = await fetch(`/api/pipelines/${encodeURIComponent(draft.id)}`, { method: "DELETE" })
			if (!res.ok) throw new Error(await readError(res))
			pipelines = pipelines.filter((pipeline) => pipeline.id !== draft?.id)
			selectedId = null
			draft = null
			draftMarkdown = ""
			savedMarkdown = ""
			if (pipelines[0]) void selectPipeline(pipelines[0].id)
		} catch (err: unknown) {
			errorText = err instanceof Error ? err.message : String(err)
		} finally {
			saving = false
		}
	}

	async function validatePipeline() {
		if (!draft) return
		errorText = ""
		lintText = ""
		if (dirty) {
			lintText = "Save before checking references."
			return
		}
		try {
			const res = await fetch(`/api/pipelines/${encodeURIComponent(draft.id)}/validate`)
			if (!res.ok) throw new Error(await readError(res))
			const result = await res.json() as { ok: boolean; errors: string[]; warnings: string[] }
			lintText = result.ok
				? (result.warnings.length ? result.warnings.join("; ") : "ok")
				: result.errors.join("; ")
		} catch (err: unknown) {
			errorText = err instanceof Error ? err.message : String(err)
		}
	}

	async function stopPipeline() {
		if (!draft) return
		await fetch(`/api/pipelines/${encodeURIComponent(draft.id)}/run`, { method: "DELETE" })
		appendRunLog("-- cancelled --")
		runStatus = "done"
	}

	async function runPipeline() {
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
			const res = await fetch(`/api/pipelines/${encodeURIComponent(draft.id)}/run`, {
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
			const res = await fetch(`/api/pipelines/${encodeURIComponent(id)}/run`, { signal: controller.signal })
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
			<h1>Pipelines</h1>
			<span>{pipelines.length} configured</span>
		</div>
		<div class="head-actions">
			<button onclick={loadAll} disabled={loading}>{loading ? "loading" : "refresh"}</button>
			<button onclick={createPipeline} disabled={creating}>{creating ? "creating" : "new pipeline"}</button>
		</div>
	</div>

	{#if errorText}
		<div class="error-banner">{errorText}</div>
	{/if}
	{#if lintText}
		<div class="lint-banner">{lintText}</div>
	{/if}

	<div class="definitions-grid">
		<aside class="definition-list" aria-label="Pipelines">
			{#each pipelines as pipeline (pipeline.id)}
				<button class:selected={pipeline.id === selectedId} onclick={() => void selectPipeline(pipeline.id)}>
					<span>{pipeline.name}</span>
					<small>{pipeline.id} · {pipeline.enabled ? "enabled" : "disabled"}</small>
				</button>
			{/each}
			{#if !loading && pipelines.length === 0}
				<div class="empty">no pipelines yet</div>
			{/if}
		</aside>

		<div class="definition-editor">
			{#if draft}
				<div class="editor-toolbar">
					<strong>{draft.id}</strong>
					<div>
						{#if runStatus === "running"}
							<button class="danger" onclick={stopPipeline}>stop</button>
						{:else}
							<label class="run-mode">
								<span>mode</span>
								<select bind:value={runMode}>
									<option value="fast">fast</option>
									<option value="balanced">balanced</option>
									<option value="deep">deep</option>
								</select>
							</label>
								<button onclick={validatePipeline} disabled={saving || loadingPipeline}>check</button>
								<button onclick={runPipeline} disabled={saving || loadingPipeline}>run</button>
							{/if}
							<button onclick={resetDraft} disabled={!dirty || saving}>reset</button>
							<button class="danger" onclick={deletePipeline} disabled={saving || loadingPipeline}>delete</button>
							<button onclick={savePipeline} disabled={!dirty || saving || loadingPipeline}>{saving ? "saving" : "save"}</button>
					</div>
				</div>
				{#if runStatus === "error" && runError}
					<div class="error-banner">error: {runError}</div>
				{/if}
				{#if runStatus === "done"}
					<div class="lint-banner">run complete</div>
				{/if}
				{#if loadingPipeline}
					<div class="lint-banner">loading pipeline source</div>
				{/if}

				<div class="task-reference">
					<span>Available tasks</span>
					{#if tasks.length}
						<code>{tasks.map((task) => task.id).join(", ")}</code>
					{:else}
						<code>none</code>
					{/if}
				</div>

				<label class="textarea-label">
					<span>Pipeline Markdown</span>
					<textarea value={draftMarkdown} spellcheck="false" disabled={loadingPipeline} oninput={(event) => { draftMarkdown = event.currentTarget.value; lintText = "" }}></textarea>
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
				<div class="empty editor-empty">select or create a pipeline</div>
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
	small,
	.task-reference span {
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

	.task-reference {
		display: grid;
		gap: 0.35rem;
	}

	code {
		display: block;
		overflow-wrap: anywhere;
		border: 1px solid var(--border);
		border-radius: 6px;
		background: #101610;
		color: #9fd69f;
		padding: 0.55rem;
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

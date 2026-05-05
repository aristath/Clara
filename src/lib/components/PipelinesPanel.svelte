<script lang="ts">
	import { onMount } from "svelte"
	import type { PipelineDefinition, TaskDefinition } from "$lib/types/task-pipeline"
	import type { ExecutionEvent } from "$lib/server/executor"
	import { normalizeRunMode, type RunMode } from "$lib/run-mode"
	import { magiStore } from "$lib/store/magi"

	let pipelines = $state<PipelineDefinition[]>([])
	let tasks = $state<TaskDefinition[]>([])
	let selectedId = $state<string | null>(null)
	let draft = $state<PipelineDefinition | null>(null)
	let stepsJson = $state("[]")
	let loading = $state(false)
	let saving = $state(false)
	let creating = $state(false)
	let errorText = $state("")
	let lintText = $state("")
	type RunStatus = "idle" | "running" | "done" | "error"
	let runStatus = $state<RunStatus>("idle")
	let runError = $state("")
	let runLog = $state<string[]>([])
	let liveOutput = $state("")
	let liveEl = $state<HTMLElement | null>(null)
	const RUN_MODE_KEY = "assistant.pipelineRunMode"
	let runMode = $state<RunMode>(
		typeof localStorage !== "undefined"
			? normalizeRunMode(localStorage.getItem(RUN_MODE_KEY))
			: "balanced",
	)

	const selected = $derived(selectedId ? pipelines.find((pipeline) => pipeline.id === selectedId) ?? null : null)
	const dirty = $derived(Boolean(draft && selected && serializeDraft(draft, parseStepsJson(false) ?? draft.steps) !== serializeDraft(selected)))

	onMount(() => {
		void loadAll()
	})

	$effect(() => {
		if (typeof localStorage !== "undefined") localStorage.setItem(RUN_MODE_KEY, runMode)
	})

	function clonePipeline(pipeline: PipelineDefinition): PipelineDefinition {
		return JSON.parse(JSON.stringify(pipeline)) as PipelineDefinition
	}

	function serializeDraft(pipeline: PipelineDefinition, steps = pipeline.steps): string {
		return JSON.stringify({ ...pipeline, steps })
	}

	async function readError(res: Response): Promise<string> {
		try {
			const body = await res.json()
			return typeof body.message === "string" ? body.message : res.statusText
		} catch {
			return res.statusText
		}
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
			if (!selectedId && pipelines[0]) selectPipeline(pipelines[0].id)
		} catch (err: unknown) {
			errorText = err instanceof Error ? err.message : String(err)
		} finally {
			loading = false
		}
	}

	function selectPipeline(id: string) {
		const pipeline = pipelines.find((item) => item.id === id)
		if (!pipeline) return
		selectedId = id
		draft = clonePipeline(pipeline)
		stepsJson = JSON.stringify(pipeline.steps, null, 2)
		errorText = ""
		lintText = ""
		runError = ""
		runLog = []
		liveOutput = ""
		runStatus = "idle"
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
			const pipeline: PipelineDefinition = await res.json()
			pipelines = [...pipelines, pipeline].sort((a, b) => a.name.localeCompare(b.name))
			selectPipeline(pipeline.id)
		} catch (err: unknown) {
			errorText = err instanceof Error ? err.message : String(err)
		} finally {
			creating = false
		}
	}

	function parseStepsJson(reportError = true): PipelineDefinition["steps"] | null {
		try {
			const parsed = JSON.parse(stepsJson)
			if (!Array.isArray(parsed)) throw new Error("Steps JSON must be an array")
			return parsed
		} catch (err: unknown) {
			if (reportError) errorText = err instanceof Error ? err.message : String(err)
			return null
		}
	}

	function currentDraftForSave(): PipelineDefinition | null {
		if (!draft) return null
		const steps = parseStepsJson()
		if (!steps) return null
		return { ...draft, steps }
	}

	async function savePipeline() {
		const next = currentDraftForSave()
		if (!next) return
		saving = true
		errorText = ""
		lintText = ""
		try {
			const res = await fetch(`/api/pipelines/${encodeURIComponent(next.id)}`, {
				method: "PUT",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify(next),
			})
			if (!res.ok) throw new Error(await readError(res))
			const saved: PipelineDefinition = await res.json()
			pipelines = pipelines.map((pipeline) => pipeline.id === saved.id ? saved : pipeline).sort((a, b) => a.name.localeCompare(b.name))
			selectPipeline(saved.id)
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
			stepsJson = "[]"
			if (pipelines[0]) selectPipeline(pipelines[0].id)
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
		const localDraft = currentDraftForSave()
		if (!localDraft) return
		const saved = selected && serializeDraft(localDraft, localDraft.steps) === serializeDraft(selected)
		if (!saved) {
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
	}

	async function runPipeline() {
		if (!draft) return
		const localDraft = currentDraftForSave()
		if (!localDraft) return
		if (selected && serializeDraft(localDraft, localDraft.steps) !== serializeDraft(selected)) {
			errorText = "Save before running."
			return
		}
		runStatus = "running"
		runError = ""
		runLog = []
		liveOutput = ""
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

	function handleRunEvent(event: ExecutionEvent | { type: "error"; error: string } | { type: "registry:truncated"; dropped: number }) {
		switch (event.type) {
			case "registry:truncated":
				runLog = [...runLog, `! ${event.dropped} earlier event${event.dropped === 1 ? "" : "s"} dropped before reconnect`]
				break
			case "node:start":
				runLog = [...runLog, `> ${event.label}`]
				liveOutput = ""
				break
			case "node:token":
				liveOutput += event.text
				if (liveEl) liveEl.scrollTop = liveEl.scrollHeight
				break
			case "node:complete":
				runLog = [...runLog, `✓ ${event.label}`]
				break
			case "node:warn":
				runLog = [...runLog, `! ${event.label}: ${event.warning}`]
				break
			case "node:error":
				runLog = [...runLog, `✗ ${event.label}`]
				runStatus = "error"
				runError = event.error
				break
			case "magi:output":
				magiStore.set({ stepId: event.id, label: event.label, output: event.output, timestamp: new Date().toISOString() })
				break
			case "done":
				runStatus = "done"
				runLog = [...runLog, "-- done --"]
				break
			case "error":
				runStatus = "error"
				runError = event.error
				break
		}
	}

	function resetDraft() {
		if (!selected) return
		draft = clonePipeline(selected)
		stepsJson = JSON.stringify(selected.steps, null, 2)
		errorText = ""
		lintText = ""
	}

	function setField<K extends keyof PipelineDefinition>(field: K, value: PipelineDefinition[K]) {
		if (!draft) return
		draft = { ...draft, [field]: value }
	}

	function setPolicyField(field: "staleAfterSeconds" | "runWhen" | "priority", value: number | string | null) {
		if (!draft) return
		const nextPolicy = { ...(draft.schedulePolicy ?? {}) }
		if (field === "runWhen") {
			if (value === "idle" || value === "immediate") nextPolicy.runWhen = value
			else delete nextPolicy.runWhen
		} else if (typeof value === "number" && Number.isFinite(value) && value > 0) {
			nextPolicy[field] = Math.floor(value)
		} else {
			delete nextPolicy[field]
		}
		draft = {
			...draft,
			schedulePolicy: Object.keys(nextPolicy).length > 0 ? nextPolicy : undefined,
		}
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
				<button class:selected={pipeline.id === selectedId} onclick={() => selectPipeline(pipeline.id)}>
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
							<button onclick={validatePipeline} disabled={saving}>check</button>
							<button onclick={runPipeline} disabled={saving}>run</button>
						{/if}
						<button onclick={resetDraft} disabled={!dirty || saving}>reset</button>
						<button class="danger" onclick={deletePipeline} disabled={saving}>delete</button>
						<button onclick={savePipeline} disabled={!dirty || saving}>{saving ? "saving" : "save"}</button>
					</div>
				</div>
				{#if runStatus === "error" && runError}
					<div class="error-banner">error: {runError}</div>
				{/if}
				{#if runStatus === "done"}
					<div class="lint-banner">run complete</div>
				{/if}

				<label class="toggle-row">
					<input type="checkbox" checked={draft.enabled} onchange={(event) => setField("enabled", event.currentTarget.checked)} />
					<span>Enabled</span>
				</label>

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
						<span>Cron Schedule</span>
						<input value={draft.schedule ?? ""} oninput={(event) => setField("schedule", event.currentTarget.value.trim() || null)} />
					</label>
					<label>
						<span>Stale After Seconds</span>
						<input type="number" min="0" value={draft.schedulePolicy?.staleAfterSeconds ?? ""} oninput={(event) => setPolicyField("staleAfterSeconds", Number(event.currentTarget.value) || null)} />
					</label>
					<label>
						<span>Run When</span>
						<select value={draft.schedulePolicy?.runWhen ?? ""} onchange={(event) => setPolicyField("runWhen", event.currentTarget.value || null)}>
							<option value="">default</option>
							<option value="idle">idle</option>
							<option value="immediate">immediate</option>
						</select>
					</label>
					<label>
						<span>Priority</span>
						<input type="number" value={draft.schedulePolicy?.priority ?? ""} oninput={(event) => setPolicyField("priority", Number(event.currentTarget.value) || null)} />
					</label>
				</div>

				<div class="task-reference">
					<span>Available tasks</span>
					{#if tasks.length}
						<code>{tasks.map((task) => task.id).join(", ")}</code>
					{:else}
						<code>none</code>
					{/if}
				</div>

				<label class="textarea-label">
					<span>Steps JSON</span>
					<textarea value={stepsJson} oninput={(event) => { stepsJson = event.currentTarget.value; lintText = "" }}></textarea>
				</label>
				{#if runLog.length}
					<div class="run-log">{runLog[runLog.length - 1]}</div>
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

	.toggle-row {
		display: flex;
		align-items: center;
		gap: 0.5rem;
	}

	.toggle-row input {
		width: auto;
	}

	input,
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

	.form-row {
		display: grid;
		grid-template-columns: repeat(auto-fit, minmax(160px, 1fr));
		gap: 0.75rem;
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
		color: #9fd69f;
		padding: 0.55rem;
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

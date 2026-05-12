<script lang="ts">
	import { onMount } from "svelte"
	import { errorMessage } from "$lib/errors"
	import { formatLocalDateTime } from "$lib/local-datetime"

	interface RunRecord {
		id: string
		kind: "chat" | "task"
		title: string
		refId: string | null
		status: "running" | "done" | "error" | "cancelled" | "interrupted"
		summary: string | null
		error: string | null
		createdAt: number
		updatedAt: number
	}

	interface RunEvent {
		id: number
		eventType: string
		payload: unknown
		createdAt: number
	}

	let runs = $state<RunRecord[]>([])
	let selectedId = $state<string | null>(null)
	let events = $state<RunEvent[]>([])
	let selectedInputs = $state<Record<string, string>>({})
	let loading = $state(false)
	let error = $state("")
	let actionError = $state("")

	onMount(() => {
		void refresh()
		const timer = setInterval(() => void refresh(false), 5000)
		return () => clearInterval(timer)
	})

	async function refresh(showLoading = true) {
		if (showLoading) loading = true
		error = ""
		try {
			const res = await fetch("/api/runs?limit=50")
			if (!res.ok) throw new Error(await res.text())
			runs = await res.json()
			if (!selectedId && runs[0]) selectedId = runs[0].id
			if (selectedId) await loadEvents(selectedId, false)
		} catch (err: unknown) {
			error = errorMessage(err)
		} finally {
			loading = false
		}
	}

	async function loadEvents(id: string, markSelected = true) {
		if (markSelected) selectedId = id
		const res = await fetch(`/api/runs/${encodeURIComponent(id)}?limit=200`)
		if (!res.ok) throw new Error(await res.text())
		const data = await res.json()
		events = data.events ?? []
		selectedInputs = data.inputs && typeof data.inputs === "object" ? data.inputs : {}
	}

	async function stopSelected() {
		if (!selected) return
		actionError = ""
		const url = selected.kind === "chat"
			? `/api/chat?runId=${encodeURIComponent(selected.id)}`
			: selected.refId
				? `/api/tasks/${encodeURIComponent(selected.refId)}/run`
				: null
		if (!url) return
		const res = await fetch(url, { method: "DELETE" })
		if (!res.ok && res.status !== 404) {
			actionError = await res.text()
			return
		}
		await refresh(false)
	}

	async function retrySelected() {
		if (!selected || selected.kind !== "task" || !selected.refId) return
		actionError = ""
		const res = await fetch(`/api/tasks/${encodeURIComponent(selected.refId)}/run`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ mode: "balanced", inputs: selectedInputs }),
		})
		if (!res.ok) {
			actionError = await res.text()
			return
		}
		void drainTaskRun(res)
		await refresh(false)
	}

	async function drainTaskRun(res: Response) {
		if (!res.body) return
		const reader = res.body.getReader()
		try {
			while (!(await reader.read()).done) {
				await refresh(false)
			}
		} catch {
			await refresh(false)
		}
	}

	function eventText(event: RunEvent): string {
		if (typeof event.payload === "string") return event.payload
		if (event.payload && typeof event.payload === "object") {
			const payload = event.payload as Record<string, unknown>
			if (typeof payload.text === "string") return payload.text
			if (typeof payload.error === "string") return payload.error
			if (typeof payload.output === "string") return payload.output
			if (typeof payload.warning === "string") return payload.warning
		}
		return JSON.stringify(event.payload)
	}

	const selected = $derived(runs.find((run) => run.id === selectedId) ?? null)
</script>

<section class="runs-panel">
	<div class="runs-head">
		<span>runs</span>
		<button onclick={() => refresh()} disabled={loading}>{loading ? "…" : "refresh"}</button>
	</div>
	{#if error}
		<div class="runs-error">{error}</div>
	{/if}
	{#if actionError}
		<div class="runs-error">{actionError}</div>
	{/if}
	<div class="runs-grid">
		<div class="runs-list">
			{#each runs as run}
				<button class="run-row" class:selected={run.id === selectedId} onclick={() => loadEvents(run.id)}>
					<span class="run-status {run.status}">{run.status}</span>
					<span class="run-title">{run.title}</span>
					<span class="run-meta">{run.kind}{run.refId ? ` · ${run.refId}` : ""} · {formatLocalDateTime(run.updatedAt)}</span>
				</button>
			{/each}
			{#if runs.length === 0}
				<div class="runs-empty">no runs recorded yet</div>
			{/if}
		</div>
		<div class="run-detail">
			{#if selected}
				<div class="detail-title">
					<span>{selected.title}</span>
					<span class="run-status {selected.status}">{selected.status}</span>
				</div>
				<div class="detail-actions">
					{#if selected.status === "running"}
						<button onclick={stopSelected}>stop</button>
					{:else if selected.kind === "task" && selected.refId}
						<button onclick={retrySelected}>retry</button>
					{/if}
					<button onclick={() => loadEvents(selected.id, false)}>reload events</button>
				</div>
				{#if selected.error}<div class="runs-error">{selected.error}</div>{/if}
				{#if selected.summary}<pre class="summary">{selected.summary}</pre>{/if}
				<div class="event-list">
					{#each events as event}
						<div class="event-row">
							<span class="event-type">{event.eventType}</span>
							<pre>{eventText(event)}</pre>
						</div>
					{/each}
				</div>
			{:else}
				<div class="runs-empty">select a run</div>
			{/if}
		</div>
	</div>
</section>

<style>
	.runs-panel {
		border-top: 1px solid #243447;
		background: var(--surface);
		font-family: monospace;
	}
	.runs-head {
		display: flex;
		align-items: center;
		justify-content: space-between;
		padding: 0.45rem 0.75rem;
		border-bottom: 1px solid #243447;
		color: var(--muted);
		text-transform: uppercase;
		letter-spacing: 0.08em;
	}
	.runs-head button {
		background: transparent;
		border: 1px solid #243447;
		color: var(--text);
		padding: 0.2rem 0.45rem;
		cursor: pointer;
	}
	.runs-grid {
		display: grid;
		grid-template-columns: minmax(220px, 0.35fr) minmax(0, 0.65fr);
		max-height: 55vh;
		min-height: 260px;
	}
	.runs-list {
		border-right: 1px solid #243447;
		overflow: auto;
	}
	.run-row {
		width: 100%;
		display: grid;
		grid-template-columns: auto 1fr;
		gap: 0.2rem 0.5rem;
		text-align: left;
		padding: 0.45rem 0.6rem;
		background: transparent;
		border: 0;
		border-bottom: 1px solid #172330;
		color: var(--text);
		cursor: pointer;
	}
	.run-row:hover,
	.run-row.selected {
		background: #0d141c;
	}
	.run-title {
		overflow: hidden;
		text-overflow: ellipsis;
		white-space: nowrap;
	}
	.run-meta {
		grid-column: 2;
		color: var(--muted);
		font-size: 0.75rem;
		overflow: hidden;
		text-overflow: ellipsis;
		white-space: nowrap;
	}
	.run-status {
		border: 1px solid #2b3c4f;
		padding: 0.05rem 0.3rem;
		font-size: 0.72rem;
		text-transform: uppercase;
	}
	.run-status.running { color: #ffd166; border-color: #5c4c1c; }
	.run-status.done { color: #78d381; border-color: #1f5c28; }
	.run-status.error,
	.run-status.interrupted { color: #ff7b7b; border-color: #5c1f1f; }
	.run-status.cancelled { color: #aaa; border-color: #444; }
	.run-detail {
		overflow: auto;
		padding: 0.75rem;
	}
	.detail-title {
		display: flex;
		align-items: center;
		justify-content: space-between;
		gap: 0.75rem;
		margin-bottom: 0.5rem;
	}
	.detail-actions {
		display: flex;
		gap: 0.4rem;
		margin-bottom: 0.5rem;
	}
	.detail-actions button {
		background: transparent;
		border: 1px solid #243447;
		color: var(--text);
		padding: 0.2rem 0.45rem;
		cursor: pointer;
	}
	.summary,
	.event-row pre {
		margin: 0;
		white-space: pre-wrap;
		word-break: break-word;
	}
	.summary {
		border: 1px solid #243447;
		padding: 0.5rem;
		margin-bottom: 0.5rem;
		color: var(--muted);
	}
	.event-list {
		display: flex;
		flex-direction: column;
		gap: 0.4rem;
	}
	.event-row {
		border: 1px solid #172330;
		padding: 0.45rem;
	}
	.event-type {
		display: block;
		color: var(--muted);
		font-size: 0.72rem;
		margin-bottom: 0.25rem;
		text-transform: uppercase;
	}
	.runs-empty,
	.runs-error {
		padding: 0.75rem;
		color: var(--muted);
	}
	.runs-error { color: #ff7b7b; }
	@media (max-width: 768px) {
		.runs-grid {
			grid-template-columns: 1fr;
			max-height: none;
		}
		.runs-list {
			border-right: 0;
			border-bottom: 1px solid #243447;
			max-height: 220px;
		}
	}
</style>

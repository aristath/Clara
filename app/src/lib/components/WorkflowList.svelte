<script lang="ts">
	import type { Workflow } from "$lib/types/workflow"

	let {
		workflows = $bindable([]),
		onselect,
	}: {
		workflows: Workflow[]
		onselect: (w: Workflow) => void
	} = $props()

	let creating = $state(false)
	let newName = $state("")

	let createError = $state("")

	async function createWorkflow() {
		if (!newName.trim()) return
		creating = true
		createError = ""
		try {
			const res = await fetch("/api/workflows", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ name: newName.trim() }),
			})
			if (!res.ok) { createError = await res.text(); return }
			const workflow: Workflow = await res.json()
			workflows = [...workflows, workflow]
			newName = ""
			onselect(workflow)
		} catch (err: any) {
			createError = err.message
		} finally {
			creating = false
		}
	}

	async function deleteWorkflow(e: MouseEvent, id: string) {
		e.stopPropagation()
		const res = await fetch(`/api/workflows/${id}`, { method: "DELETE" })
		if (res.ok) workflows = workflows.filter((w) => w.id !== id)
	}

	function handleKeyDown(e: KeyboardEvent) {
		if (e.key === "Enter") createWorkflow()
	}
</script>

<div class="list">
	<div class="list-header">
		<span>Workflows</span>
	</div>

	{#if workflows.length === 0}
		<p class="empty">No workflows yet.</p>
	{:else}
		{#each workflows as wf (wf.id)}
			<div class="item" role="listitem">
				<button class="item-select" type="button" onclick={() => onselect(wf)}>
					<div class="item-main">
						<span class="item-name">{wf.name}</span>
						{#if wf.schedule}
							<span class="item-cron">{wf.schedule}</span>
						{/if}
					</div>
				</button>
				<div class="item-actions">
					<span class="item-nodes">{wf.nodes.length} node{wf.nodes.length !== 1 ? "s" : ""}</span>
					<button class="delete-btn" type="button" onclick={(e) => deleteWorkflow(e, wf.id)}>✕</button>
				</div>
			</div>
		{/each}
	{/if}

	{#if createError}
		<p class="create-error">{createError}</p>
	{/if}
	<div class="new-row">
		<input
			bind:value={newName}
			onkeydown={handleKeyDown}
			placeholder="New workflow name…"
			disabled={creating}
		/>
		<button onclick={createWorkflow} disabled={creating || !newName.trim()}>
			{creating ? "…" : "Create"}
		</button>
	</div>
</div>

<style>
	.list {
		display: flex;
		flex-direction: column;
		gap: 0;
		height: 100%;
		overflow: hidden;
	}

	.list-header {
		padding: 0.75rem 1rem 0.5rem;
		font-size: 1.1rem;
		text-transform: uppercase;
		letter-spacing: 0.08em;
		color: var(--muted);
		border-bottom: 1px solid var(--border);
	}

	.empty {
		color: var(--muted);
		font-size: 1.3rem;
		padding: 1rem;
	}

	.item {
		display: flex;
		align-items: center;
		justify-content: space-between;
		padding: 0.25rem 0.5rem 0.25rem 1rem;
		border-bottom: 1px solid var(--border);
		gap: 0.5rem;
	}

	.item:hover { background: var(--surface); }

	.item-select {
		display: flex;
		flex: 1;
		align-items: center;
		background: none;
		border: none;
		padding: 0.35rem 0;
		text-align: left;
		cursor: pointer;
		font: inherit;
		color: inherit;
		min-width: 0;
	}

	.item-select:focus-visible {
		outline: 1px solid var(--primary);
		border-radius: 4px;
	}

	.item-main {
		display: flex;
		flex-direction: column;
		gap: 0.15rem;
		min-width: 0;
	}

	.item-name {
		font-size: 1.35rem;
		white-space: nowrap;
		overflow: hidden;
		text-overflow: ellipsis;
	}

	.item-cron {
		font-size: 1.1rem;
		color: var(--muted);
	}

	.item-actions {
		display: flex;
		align-items: center;
		gap: 0.5rem;
		flex-shrink: 0;
	}

	.item-nodes {
		font-size: 1.1rem;
		color: var(--muted);
	}

	.delete-btn {
		background: none;
		border: none;
		color: var(--muted);
		cursor: pointer;
		padding: 0.1rem 0.3rem;
		font-size: 1.15rem;
		border-radius: 3px;
	}

	.delete-btn:hover { color: var(--error); }

	.new-row {
		display: flex;
		gap: 0.5rem;
		padding: 0.75rem 1rem;
		margin-top: auto;
		border-top: 1px solid var(--border);
	}

	input {
		flex: 1;
		background: var(--bg);
		border: 1px solid var(--border);
		color: var(--text);
		padding: 0.4rem 0.5rem;
		border-radius: 4px;
		font-family: inherit;
		font-size: 1.25rem;
	}

	input:focus {
		outline: 1px solid var(--primary);
		border-color: var(--primary);
	}

	button {
		background: var(--surface);
		border: 1px solid var(--border);
		color: var(--text);
		padding: 0.4rem 0.75rem;
		border-radius: 4px;
		cursor: pointer;
		font-family: inherit;
		font-size: 1.25rem;
	}

	button:disabled { opacity: 0.5; cursor: default; }
	button:not(:disabled):hover { border-color: var(--primary); color: var(--primary); }

	.create-error { color: var(--error); font-size: 0.75rem; padding: 0 1rem; margin: 0; }
</style>

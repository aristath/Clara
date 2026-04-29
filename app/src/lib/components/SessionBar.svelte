<script lang="ts">
	import { sessionStore, type SessionRow } from '$lib/store/session'
	import type { AgentConfig } from '$lib/server/agents'

	let {
		agents = [],
	}: {
		agents: AgentConfig[]
	} = $props()

	let { sessions, activeId } = $derived($sessionStore as { sessions: SessionRow[]; activeId: string | null })

	let activeSession = $derived(sessions.find((s: SessionRow) => s.id === activeId) ?? null)
	let localAgentId = $state<string | null>(null)

	$effect(() => {
		localAgentId = activeSession?.agent_id ?? null
	})

	let editingId = $state<string | null>(null)
	let editName = $state('')
	let creating = $state(false)

	async function switchSession(id: string) {
		sessionStore.update((state) => ({ ...state, activeId: id }))
	}

	async function createSession() {
		creating = true
		try {
			await sessionStore.create()
		} finally {
			creating = false
		}
	}

	function startRename(session: SessionRow) {
		editingId = session.id
		editName = session.name
	}

	async function confirmRename() {
		if (editingId && editName.trim()) {
			await sessionStore.rename(editingId, editName.trim())
		}
		editingId = null
	}

	function cancelRename() {
		editingId = null
	}

	async function deleteSession(id: string) {
		if (id === activeId && sessions.length <= 1) return
		await sessionStore.remove(id)
	}

	async function handleKeyDown(e: KeyboardEvent) {
		if (editingId === null) return
		if (e.key === 'Enter') {
			e.preventDefault()
			await confirmRename()
		} else if (e.key === 'Escape') {
			cancelRename()
		}
	}

	async function onAgentChange(e: Event) {
		const value = (e.target as HTMLSelectElement).value
		const newAgentId = value || null
		if (activeId && newAgentId !== localAgentId) {
			localAgentId = newAgentId
			await sessionStore.updateAgent(activeId, newAgentId)
		}
	}
</script>

<div class="session-bar">
	{#if sessions.length === 0}
		<button class="new-btn" onclick={createSession} disabled={creating}>
			{creating ? '…' : '+'}
		</button>
	{:else}
		<div class="tabs">
			{#each sessions as session (session.id)}
				{#if editingId === session.id}
					<div class="tab editing">
						<input
							bind:value={editName}
							onkeydown={handleKeyDown}
							onblur={confirmRename}
						/>
					</div>
				{:else}
					<div
						class="tab"
						class:active={session.id === activeId}
						onclick={() => switchSession(session.id)}
						ondblclick={() => startRename(session)}
						onkeydown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); switchSession(session.id) } }}
						role="button"
						tabindex="0"
					>
						<span class="tab-name" title={session.name}>
							{session.name}
						</span>
						{#if session.id === activeId && sessions.length > 1}
							<button
								class="tab-close"
								onclick={(e) => { e.stopPropagation(); deleteSession(session.id) }}
								title="Delete session"
							>
								✕
							</button>
						{/if}
					</div>
				{/if}
			{/each}
		</div>
		<button class="new-btn" onclick={createSession} disabled={creating} title="New session">
			{creating ? '…' : '+'}
		</button>
	{/if}

	{#if activeSession && agents.length > 0}
		<div class="agent-select">
			<select bind:value={localAgentId} onchange={onAgentChange}>
				<option value="">Default</option>
				{#each agents as agent}
					<option value={agent.id}>{agent.name}</option>
				{/each}
			</select>
		</div>
	{/if}
</div>

<style>
	.session-bar {
		display: flex;
		align-items: center;
		gap: 0.25rem;
		padding: 0.3rem 0.5rem;
		border-bottom: 1px solid var(--border);
		background: var(--surface);
		flex-shrink: 0;
		overflow-x: auto;
		overflow-y: hidden;
	}

	.tabs {
		display: flex;
		gap: 0.15rem;
		flex: 1;
		overflow-x: auto;
		overflow-y: hidden;
		min-width: 0;
	}

	.tabs::-webkit-scrollbar {
		height: 2px;
	}
	.tabs::-webkit-scrollbar-thumb {
		background: var(--border);
		border-radius: 1px;
	}

	.tab {
		display: flex;
		align-items: center;
		gap: 0.3rem;
		padding: 0.3rem 0.6rem;
		border-radius: 6px 6px 0 0;
		font-size: 1.15rem;
		color: var(--muted);
		cursor: pointer;
		white-space: nowrap;
		border: 1px solid transparent;
		background: transparent;
		position: relative;
		min-width: 0;
		max-width: 180px;
		flex-shrink: 0;
	}

	.tab:hover {
		background: var(--bg);
		color: var(--text);
	}

	.tab.active {
		color: var(--text);
		background: var(--bg);
		border-color: var(--border);
		border-bottom-color: var(--bg);
	}

	.tab-name {
		overflow: hidden;
		text-overflow: ellipsis;
		white-space: nowrap;
		font-size: 1.15rem;
	}

	.tab-close {
		background: none;
		border: none;
		color: var(--muted);
		cursor: pointer;
		padding: 0 0.15rem;
		font-size: 1rem;
		line-height: 1;
		border-radius: 3px;
		opacity: 0;
		transition: opacity 0.15s;
	}

	.tab:hover .tab-close,
	.tab.active .tab-close {
		opacity: 1;
	}

	.tab-close:hover {
		color: var(--error);
		background: color-mix(in srgb, var(--error) 10%, transparent);
	}

	.tab.editing {
		padding: 0.2rem 0.4rem;
	}

	.tab.editing input {
		background: var(--bg);
		border: 1px solid var(--primary);
		color: var(--text);
		font-family: inherit;
		font-size: 1.15rem;
		padding: 0.15rem 0.3rem;
		border-radius: 3px;
		width: 120px;
		outline: none;
	}

	.new-btn {
		background: none;
		border: 1px solid var(--border);
		color: var(--muted);
		cursor: pointer;
		padding: 0.25rem 0.5rem;
		font-size: 1.3rem;
		border-radius: 6px;
		line-height: 1;
		flex-shrink: 0;
		transition: all 0.15s;
	}

	.new-btn:hover:not(:disabled) {
		color: var(--text);
		border-color: var(--text);
	}

	.new-btn:disabled {
		opacity: 0.5;
		cursor: default;
	}

	.agent-select {
		flex-shrink: 0;
		margin-left: auto;
		padding-left: 0.5rem;
	}

	.agent-select select {
		background: var(--bg);
		border: 1px solid var(--border);
		color: var(--text);
		font-family: inherit;
		font-size: 1.1rem;
		padding: 0.2rem 0.3rem;
		border-radius: 4px;
		cursor: pointer;
	}

	.agent-select select:focus {
		outline: 1px solid var(--primary);
		border-color: var(--primary);
	}
</style>

<script lang="ts">
	import type { PageData } from "./$types"
	import SettingsModal from "$lib/components/SettingsModal.svelte"
	import Chat from "$lib/components/Chat.svelte"
	import SessionBar from "$lib/components/SessionBar.svelte"
	import WorkflowBuilder from "$lib/components/WorkflowBuilder.svelte"
	import RunsPanel from "$lib/components/RunsPanel.svelte"
	import DiagnosticsPanel from "$lib/components/DiagnosticsPanel.svelte"
	import ArtifactsPanel from "$lib/components/ArtifactsPanel.svelte"
	import type { Settings } from "$lib/server/settings"
	import type { Workflow } from "$lib/types/workflow"
	import type { AgentConfig } from "$lib/server/agents"
	import { sessionStore } from "$lib/store/session"
	import { magiStore } from "$lib/store/magi"

	let { data }: { data: PageData } = $props()

	let settingsOpen = $state(false)
	let settings: Settings = $state({
		llmBaseUrl: "",
		llmApiKey: "",
		defaultModel: "",
		contextSize: 0,
		mcpServers: [],
		workspace: "",
	})
	let models = $state<string[]>([])
	let workflows = $state<Workflow[]>([])
	let agents = $state<AgentConfig[]>([])
	// Reference equality on the prop tuple — when SvelteKit re-runs `load()`
	// it returns fresh arrays/objects, so simple identity checks catch real
	// updates without the cost (or hash collisions) of stringifying everything.
	let lastSeen: {
		settings: typeof data.settings | null
		models: typeof data.models | null
		workflows: typeof data.workflows | null
		agents: typeof data.agents | null
	} = { settings: null, models: null, workflows: null, agents: null }

	$effect(() => {
		if (
			data.settings === lastSeen.settings &&
			data.models === lastSeen.models &&
			data.workflows === lastSeen.workflows &&
			data.agents === lastSeen.agents
		) return
		lastSeen = { settings: data.settings, models: data.models, workflows: data.workflows, agents: data.agents }
		settings = { ...data.settings }
		models = [...data.models]
		workflows = [...data.workflows]
		agents = [...data.agents]
	})

	// Load sessions from DB on mount
	$effect(() => {
		sessionStore.load()
	})

	function onSettingsSave(updated: Settings) {
		settings = updated
	}

	const WF_OPEN_KEY = 'assistant.wfOpen'
	let wfOpen = $state(
		typeof localStorage !== 'undefined' && localStorage.getItem(WF_OPEN_KEY) !== null
			? localStorage.getItem(WF_OPEN_KEY) === 'true'
			: false
	)
	$effect(() => {
		if (typeof localStorage !== 'undefined') {
			localStorage.setItem(WF_OPEN_KEY, String(wfOpen))
		}
	})

	let magiOpen = $state(false)
	let creating = $state(false)
	const RUNS_OPEN_KEY = 'assistant.runsOpen'
	let runsOpen = $state(
		typeof localStorage !== 'undefined' && localStorage.getItem(RUNS_OPEN_KEY) !== null
			? localStorage.getItem(RUNS_OPEN_KEY) === 'true'
			: false
	)
	$effect(() => {
		if (typeof localStorage !== 'undefined') {
			localStorage.setItem(RUNS_OPEN_KEY, String(runsOpen))
		}
	})
	const DIAG_OPEN_KEY = 'assistant.diagOpen'
	let diagOpen = $state(
		typeof localStorage !== 'undefined' && localStorage.getItem(DIAG_OPEN_KEY) !== null
			? localStorage.getItem(DIAG_OPEN_KEY) === 'true'
			: false
	)
	$effect(() => {
		if (typeof localStorage !== 'undefined') {
			localStorage.setItem(DIAG_OPEN_KEY, String(diagOpen))
		}
	})
	const ARTIFACTS_OPEN_KEY = 'assistant.artifactsOpen'
	let artifactsOpen = $state(
		typeof localStorage !== 'undefined' && localStorage.getItem(ARTIFACTS_OPEN_KEY) !== null
			? localStorage.getItem(ARTIFACTS_OPEN_KEY) === 'true'
			: false
	)
	$effect(() => {
		if (typeof localStorage !== 'undefined') {
			localStorage.setItem(ARTIFACTS_OPEN_KEY, String(artifactsOpen))
		}
	})

	$effect(() => {
		if ($magiStore) magiOpen = true
	})

	function onWorkflowSave(updated: Workflow) {
		workflows = workflows.map(w => w.id === updated.id ? updated : w)
	}

	async function createWorkflow() {
		creating = true
		try {
			const res = await fetch('/api/workflows', {
				method: 'POST',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({ name: 'New Workflow' }),
			})
			if (!res.ok) return
			const wf: Workflow = await res.json()
			workflows = [...workflows, wf]
		} finally {
			creating = false
		}
	}

	async function deleteWorkflow(id: string) {
		const res = await fetch(`/api/workflows/${id}`, { method: 'DELETE' })
		if (!res.ok) return
		workflows = workflows.filter(w => w.id !== id)
	}
</script>

<div class="app">
	<header>
		<span class="brand">Assistant</span>
		<div class="header-actions">
			<button class="icon-btn" class:active={wfOpen} onclick={() => (wfOpen = !wfOpen)} title="Toggle workflows">
				<svg xmlns="http://www.w3.org/2000/svg" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
					<path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"/>
				</svg>
			</button>
			<button class="icon-btn" class:active={runsOpen} onclick={() => (runsOpen = !runsOpen)} title="Toggle runs">
				<svg xmlns="http://www.w3.org/2000/svg" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
					<path d="M3 3v18h18"/>
					<path d="m7 13 3 3 7-9"/>
				</svg>
			</button>
			<button class="icon-btn" class:active={diagOpen} onclick={() => (diagOpen = !diagOpen)} title="Toggle diagnostics">
				<svg xmlns="http://www.w3.org/2000/svg" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
					<path d="M4 19h16"/>
					<path d="M6 16V8"/>
					<path d="M12 16V5"/>
					<path d="M18 16v-3"/>
				</svg>
			</button>
			<button class="icon-btn" class:active={artifactsOpen} onclick={() => (artifactsOpen = !artifactsOpen)} title="Toggle artifacts">
				<svg xmlns="http://www.w3.org/2000/svg" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
					<rect x="3" y="3" width="18" height="18" rx="2"/>
					<circle cx="8.5" cy="8.5" r="1.5"/>
					<path d="m21 15-5-5L5 21"/>
				</svg>
			</button>
			<button class="icon-btn" onclick={() => (settingsOpen = true)} title="Settings">
				<svg xmlns="http://www.w3.org/2000/svg" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
					<circle cx="12" cy="12" r="3" />
					<path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 0 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 0 1-2.83-2.83l-.06-.06A1.65 1.65 0 0 0 4.68 15a1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 0 1 2.83-2.83l.06.06A1.65 1.65 0 0 0 9 4.68a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 0 1 2.83 2.83l-.06.06A1.65 1.65 0 0 0 19.4 9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z" />
				</svg>
			</button>
		</div>
	</header>

	<main>
		<SessionBar />
		<Chat />
		{#if runsOpen}
			<RunsPanel />
		{/if}
		{#if diagOpen}
			<DiagnosticsPanel />
		{/if}
		{#if artifactsOpen}
			<ArtifactsPanel />
		{/if}

		<details open={wfOpen} class="wf-panel">
			<summary class="wf-summary" onclick={(e) => {
				// Prevent the native collapse/expand from firing since we control it via wfOpen
				e.preventDefault()
				wfOpen = !wfOpen
			}}>
				<span class="wf-summary-label">workflows</span>
				<span class="wf-summary-toggle">{wfOpen ? '▼' : '▲'}</span>
			</summary>
			<div class="wf-top">
				<button class="wf-new" onclick={createWorkflow} disabled={creating}>
					{creating ? '…' : '+ new workflow'}
				</button>
			</div>
			<div class="wf-list">
				{#each workflows as wf (wf.id)}
					<WorkflowBuilder
						workflow={wf}
						onsave={onWorkflowSave}
						ondelete={() => deleteWorkflow(wf.id)}
					/>
				{/each}
				{#if workflows.length === 0}
					<div class="wf-empty">no workflows yet</div>
				{/if}
			</div>
		</details>
	</main>

	<div class="magi-panel" class:open={magiOpen}>
		<button class="magi-header" onclick={() => (magiOpen = !magiOpen)}>
			<span class="magi-title">MAGI▲</span>
			{#if $magiStore}
				<span class="magi-meta">{$magiStore.label} — {new Date($magiStore.timestamp).toLocaleTimeString()}</span>
			{/if}
			<span class="magi-toggle">{magiOpen ? '▼' : '▲'}</span>
		</button>
		{#if magiOpen}
			<div class="magi-body">
				{#if $magiStore}
					<pre class="magi-output">{$magiStore.output}</pre>
				{:else}
					<span class="magi-empty">no MAGI output yet</span>
				{/if}
			</div>
		{/if}
	</div>
</div>

{#if settingsOpen}
	<SettingsModal
		bind:open={settingsOpen}
		{models}
		{settings}
		onsave={onSettingsSave}
	/>
{/if}

<style>
	.app {
		display: grid;
		grid-template-rows: 44px 1fr auto;
		height: 100vh;
		overflow: hidden;
	}

	@media (max-width: 768px) {
		.app {
			grid-template-rows: 44px auto auto;
			height: auto;
			min-height: 100vh;
			overflow: visible;
		}
	}

	header {
		display: flex;
		align-items: center;
		justify-content: space-between;
		padding: 0 1rem;
		border-bottom: 1px solid var(--border);
		background: var(--surface);
	}

	@media (max-width: 768px) {
		header {
			position: sticky;
			top: 0;
			z-index: 2;
		}
	}

	.brand {
		font-size: 1rem;
		font-weight: bold;
		letter-spacing: 0.1em;
		text-transform: uppercase;
	}

	.header-actions {
		display: flex;
		align-items: center;
		gap: 0.25rem;
	}

	.icon-btn {
		background: none;
		border: none;
		color: var(--muted);
		cursor: pointer;
		padding: 0.25rem;
		display: flex;
		align-items: center;
		border-radius: 4px;
	}

	.icon-btn:hover { color: var(--text); }
	.icon-btn.active { color: var(--text); }

	main {
		display: flex;
		flex-direction: column;
		min-width: 0;
		min-height: 0;
		flex: 1;
		overflow: hidden;
	}

	@media (max-width: 768px) {
		main {
			min-height: calc(100vh - 44px);
			overflow: visible;
		}
	}

	.wf-panel {
		flex-shrink: 0;
		border-top: 1px solid var(--border);
		background: var(--surface);
	}

	.wf-panel[open] {
		border-color: #1a4a1a;
	}

	.wf-summary {
		display: flex;
		align-items: center;
		justify-content: space-between;
		padding: 0.3rem 0.75rem;
		cursor: pointer;
		user-select: none;
		font-family: monospace;
		font-size: 0.85rem;
		color: var(--muted);
		list-style: none;
	}

	.wf-summary::-webkit-details-marker {
		display: none;
	}

	.wf-summary:hover {
		color: var(--text);
		background: #0d0d0d;
	}

	.wf-summary-label {
		text-transform: uppercase;
		letter-spacing: 0.08em;
	}

	.wf-summary-toggle {
		flex-shrink: 0;
	}

	.wf-top {
		padding: 0.5rem 0.75rem;
		border-bottom: 1px solid #1a4a1a;
		flex-shrink: 0;
	}

	.wf-new {
		background: transparent;
		border: 1px solid #1a4a1a;
		color: #33ff33;
		font-family: monospace;
		font-size: 1rem;
		padding: 0.25rem 0.5rem;
		cursor: pointer;
	}
	.wf-new:hover:not(:disabled) { border-color: #33ff33; }
	.wf-new:disabled { opacity: 0.4; cursor: default; }

	.wf-list {
		display: flex;
		flex-direction: column;
		max-height: 60vh;
		overflow-y: auto;
	}

	.wf-empty {
		padding: 2rem;
		color: #1a4a1a;
		font-family: monospace;
		font-size: 1rem;
		text-align: center;
	}

	.magi-panel {
		border-top: 1px solid #1a4a1a;
		background: #0a0a0a;
		font-family: monospace;
		flex-shrink: 0;
	}

	.magi-header {
		display: flex;
		align-items: center;
		gap: 0.75rem;
		padding: 0.3rem 0.75rem;
		width: 100%;
		background: transparent;
		border: none;
		color: #33ff33;
		font-family: monospace;
		font-size: 1rem;
		cursor: pointer;
		text-align: left;
	}
	.magi-header:hover { background: #0d0d0d; }

	.magi-title { font-weight: bold; color: #33ff33; flex-shrink: 0; }
	.magi-meta  { color: #1a6a1a; font-size: 0.85rem; flex: 1; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
	.magi-toggle { color: #1a6a1a; flex-shrink: 0; }

	.magi-body {
		max-height: 260px;
		overflow-y: auto;
		border-top: 1px solid #1a4a1a;
	}

	.magi-output {
		margin: 0;
		padding: 0.75rem;
		color: #33ff33;
		font-family: monospace;
		font-size: 0.85rem;
		white-space: pre-wrap;
		word-break: break-word;
		line-height: 1.5;
	}

	.magi-empty {
		display: block;
		padding: 0.75rem;
		color: #1a4a1a;
		font-family: monospace;
		font-size: 0.85rem;
	}
</style>

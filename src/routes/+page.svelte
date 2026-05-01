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
	type AppView = 'chat' | 'workflows' | 'runs' | 'artifacts' | 'diagnostics'
	const ACTIVE_VIEW_KEY = 'assistant.activeView'
	let activeView = $state<AppView>(
		typeof localStorage !== 'undefined'
			? normalizeView(localStorage.getItem(ACTIVE_VIEW_KEY))
			: 'chat'
	)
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

	let magiOpen = $state(false)
	let creating = $state(false)

	$effect(() => {
		if (typeof localStorage !== 'undefined') {
			localStorage.setItem(ACTIVE_VIEW_KEY, activeView)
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

	function normalizeView(value: string | null): AppView {
		return value === 'workflows' || value === 'runs' || value === 'artifacts' || value === 'diagnostics'
			? value
			: 'chat'
	}

	function openSettings() {
		settingsOpen = true
	}
</script>

<div class="app">
	<aside class="sidebar" aria-label="Primary">
		<div class="brand-block">
			<span class="brand-mark">A</span>
			<div>
				<span class="brand">Assistant</span>
				<span class="brand-sub">local</span>
			</div>
		</div>

		<nav class="nav-menu">
			<button class:active={activeView === 'chat'} onclick={() => (activeView = 'chat')}>
				<span class="nav-icon">●</span>
				<span>Chat</span>
			</button>
			<button class:active={activeView === 'workflows'} onclick={() => (activeView = 'workflows')}>
				<span class="nav-icon">↻</span>
				<span>Workflows</span>
			</button>
			<button class:active={activeView === 'runs'} onclick={() => (activeView = 'runs')}>
				<span class="nav-icon">✓</span>
				<span>Runs</span>
			</button>
			<button class:active={activeView === 'artifacts'} onclick={() => (activeView = 'artifacts')}>
				<span class="nav-icon">▧</span>
				<span>Artifacts</span>
			</button>
			<button class:active={activeView === 'diagnostics'} onclick={() => (activeView = 'diagnostics')}>
				<span class="nav-icon">▥</span>
				<span>Diagnostics</span>
			</button>
		</nav>

		<div class="sidebar-spacer"></div>

		<button class="settings-nav" onclick={openSettings}>
			<span class="nav-icon">⚙</span>
			<span>Settings</span>
		</button>
	</aside>

	<main>
		<section class="view chat-view" class:active={activeView === 'chat'}>
			<SessionBar />
			<Chat />
		</section>

		{#if activeView === 'runs'}
			<section class="view active">
				<RunsPanel />
			</section>
		{/if}

		{#if activeView === 'diagnostics'}
			<section class="view active">
				<DiagnosticsPanel />
			</section>
		{/if}

		{#if activeView === 'artifacts'}
			<section class="view active">
				<ArtifactsPanel />
			</section>
		{/if}

		{#if activeView === 'workflows'}
			<section class="view workflows-view active">
				<div class="wf-top">
					<div>
						<h1>Workflows</h1>
						<span>{workflows.length} configured</span>
					</div>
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
			</section>
		{/if}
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
		grid-template-columns: 216px minmax(0, 1fr);
		grid-template-rows: minmax(0, 1fr) auto;
		height: 100vh;
		overflow: hidden;
	}

	@media (max-width: 768px) {
		.app {
			grid-template-columns: 1fr;
			grid-template-rows: auto minmax(0, 1fr) auto;
			height: auto;
			min-height: 100vh;
			overflow: visible;
		}
	}

	.sidebar {
		grid-row: 1 / 3;
		display: flex;
		flex-direction: column;
		min-width: 0;
		min-height: 0;
		border-right: 1px solid var(--border);
		background: #141414;
	}

	.brand-block {
		display: flex;
		align-items: center;
		gap: 0.65rem;
		min-height: 64px;
		padding: 0.75rem;
		border-bottom: 1px solid var(--border);
	}

	.brand-mark {
		display: grid;
		place-items: center;
		width: 34px;
		height: 34px;
		border: 1px solid #305236;
		border-radius: 7px;
		color: #78d381;
		font-weight: bold;
	}

	.brand {
		display: block;
		font-size: 1rem;
		font-weight: bold;
		letter-spacing: 0.1em;
		text-transform: uppercase;
	}

	.brand-sub {
		display: block;
		color: var(--muted);
		font-size: 0.75rem;
		margin-top: 0.1rem;
		text-transform: uppercase;
	}

	.nav-menu {
		display: flex;
		flex-direction: column;
		gap: 0.2rem;
		padding: 0.6rem;
	}

	.nav-menu button,
	.settings-nav {
		display: flex;
		align-items: center;
		gap: 0.55rem;
		width: 100%;
		background: transparent;
		border: none;
		color: var(--muted);
		cursor: pointer;
		font-family: monospace;
		font-size: 0.95rem;
		padding: 0.55rem 0.65rem;
		text-align: left;
		border-radius: 7px;
	}

	.nav-menu button:hover,
	.settings-nav:hover {
		background: #1c1c1c;
		color: var(--text);
	}

	.nav-menu button.active {
		background: #203024;
		color: #dff6df;
	}

	.nav-icon {
		display: inline-grid;
		place-items: center;
		width: 1.35rem;
		color: #78d381;
	}

	.sidebar-spacer { flex: 1; }

	.settings-nav {
		border-top: 1px solid var(--border);
		border-radius: 0;
		padding: 0.75rem;
	}

	main {
		grid-column: 2;
		grid-row: 1;
		display: flex;
		flex-direction: column;
		min-width: 0;
		min-height: 0;
		flex: 1;
		overflow: hidden;
	}

	@media (max-width: 768px) {
		.sidebar {
			position: sticky;
			top: 0;
			z-index: 3;
			grid-row: 1;
			border-right: 0;
			border-bottom: 1px solid var(--border);
		}

		.brand-block {
			min-height: auto;
			padding: 0.55rem 0.75rem;
		}

		.nav-menu {
			flex-direction: row;
			overflow-x: auto;
			padding: 0.4rem 0.55rem;
		}

		.nav-menu button,
		.settings-nav {
			width: auto;
			flex: 0 0 auto;
			white-space: nowrap;
		}

		.sidebar-spacer { display: none; }

		.settings-nav {
			border-top: 1px solid var(--border);
		}

		main {
			grid-column: 1;
			grid-row: 2;
			min-height: calc(100vh - 44px);
			overflow: visible;
		}
	}

	.view {
		display: none;
		flex-direction: column;
		min-width: 0;
		min-height: 0;
		height: 100%;
		overflow: hidden;
	}

	.view.active {
		display: flex;
	}

	.view.active > :global(.runs-panel),
	.view.active > :global(.artifacts),
	.view.active > :global(.diagnostics) {
		display: flex;
		flex-direction: column;
		height: 100%;
		min-height: 0;
		border-top: 0;
	}

	.view.active :global(.runs-grid),
	.view.active :global(.artifact-grid) {
		flex: 1;
		max-height: none;
	}

	.workflows-view {
		background: var(--surface);
	}

	.wf-top {
		display: flex;
		align-items: center;
		justify-content: space-between;
		gap: 1rem;
		padding: 0.75rem;
		border-bottom: 1px solid #1a4a1a;
		flex-shrink: 0;
	}

	.wf-top h1 {
		font-size: 1rem;
		font-weight: bold;
		letter-spacing: 0.08em;
		text-transform: uppercase;
	}

	.wf-top span {
		color: #1a8a1a;
		font-size: 0.8rem;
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
		flex: 1;
		min-height: 0;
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
		grid-column: 2;
		grid-row: 2;
		border-top: 1px solid #1a4a1a;
		background: #0a0a0a;
		font-family: monospace;
		flex-shrink: 0;
	}

	@media (max-width: 768px) {
		.magi-panel {
			grid-column: 1;
			grid-row: 3;
		}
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

<script lang="ts">
	import type { PageData } from "./$types"
	import SettingsModal from "$lib/components/SettingsModal.svelte"
	import Chat from "$lib/components/Chat.svelte"
	import SessionBar from "$lib/components/SessionBar.svelte"
	import WorkflowBuilder from "$lib/components/WorkflowBuilder.svelte"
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
	let lastDataVersion = $state("")

	$effect(() => {
		const version = JSON.stringify({
			settings: data.settings,
			models: data.models,
			workflows: data.workflows.map((w) => `${w.id}:${w.name}:${JSON.stringify(w.steps).length}`),
			agents: data.agents,
		})
		if (version === lastDataVersion) return
		lastDataVersion = version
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

	const CHAT_OPEN_KEY = 'assistant.chatOpen'
	let chatOpen = $state(
		typeof localStorage !== 'undefined' && localStorage.getItem(CHAT_OPEN_KEY) !== null
			? localStorage.getItem(CHAT_OPEN_KEY) === 'true'
			: true
	)
	$effect(() => {
		if (typeof localStorage !== 'undefined') {
			localStorage.setItem(CHAT_OPEN_KEY, String(chatOpen))
		}
	})

	let magiOpen = $state(false)
	let creating = $state(false)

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
			<button class="icon-btn" class:active={chatOpen} onclick={() => (chatOpen = !chatOpen)} title="Toggle chat">
				<svg xmlns="http://www.w3.org/2000/svg" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
					<path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"/>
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

	<div class="columns" class:no-chat={!chatOpen}>
		<main class="left">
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
		</main>

		<aside class="right">
			<SessionBar {agents} />
			<Chat />
		</aside>
	</div>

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

<SettingsModal
	bind:open={settingsOpen}
	{models}
	{settings}
	onsave={onSettingsSave}
/>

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

	.columns {
		display: grid;
		grid-template-columns: 1fr 1fr;
		grid-template-areas: "left right";
		overflow: hidden;
		transition: grid-template-columns 0.2s ease, grid-template-rows 0.2s ease;
	}
	.columns.no-chat {
		grid-template-columns: 1fr 0fr;
	}

	.left  { grid-area: left;  }
	.right { grid-area: right; }

	@media (max-width: 768px) {
		.columns {
			grid-template-columns: 1fr;
			grid-template-rows: calc(100vh - 44px) auto;
			grid-template-areas: "right" "left";
			overflow: visible;
		}
		.columns.no-chat {
			grid-template-columns: 1fr;
			grid-template-rows: 0 auto;
		}
	}

	.left {
		min-width: 0;
		min-height: 0;
		overflow: hidden;
		display: flex;
		flex-direction: column;
		background: #0a0a0a;
	}

	@media (max-width: 768px) {
		.left {
			overflow: visible;  /* let the page scroll, not the column */
		}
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
		flex: 1;
		overflow-y: auto;
	}

	.wf-empty {
		padding: 2rem;
		color: #1a4a1a;
		font-family: monospace;
		font-size: 1rem;
		text-align: center;
	}

	.right {
		min-width: 0;
		min-height: 0;
		border-left: 1px solid var(--border);
		overflow: hidden;
		display: flex;
		flex-direction: column;
	}

	@media (max-width: 768px) {
		.right {
			border-left: none;
			border-bottom: 1px solid var(--border);
		}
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

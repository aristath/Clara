<script lang="ts">
	import { tick } from "svelte"
	import type { PageData } from "./$types"
	import SettingsModal from "$lib/components/SettingsModal.svelte"
	import Chat from "$lib/components/Chat.svelte"
	import WorkflowBuilder from "$lib/components/WorkflowBuilder.svelte"
	import RunsPanel from "$lib/components/RunsPanel.svelte"
	import DiagnosticsPanel from "$lib/components/DiagnosticsPanel.svelte"
	import ArtifactsPanel from "$lib/components/ArtifactsPanel.svelte"
	import OpenMemoryPanel from "$lib/components/OpenMemoryPanel.svelte"
	import SkillsPanel from "$lib/components/SkillsPanel.svelte"
	import TasksPanel from "$lib/components/TasksPanel.svelte"
	import PipelinesPanel from "$lib/components/PipelinesPanel.svelte"
	import BrowserPanel from "$lib/components/BrowserPanel.svelte"
	import VncPanel from "$lib/components/VncPanel.svelte"
	import type { Settings } from "$lib/server/settings"
	import type { Workflow } from "$lib/types/workflow"
	import type { AgentConfig } from "$lib/server/agents"
	import type { UserProfile } from "$lib/server/user-context"
	import { sessionStore } from "$lib/store/session"
	import { magiStore } from "$lib/store/magi"

	let { data }: { data: PageData } = $props()

	let settingsOpen = $state(false)
	type AppView = 'chat' | 'workflows' | 'tasks' | 'pipelines' | 'browser' | 'vnc' | 'skills' | 'memory' | 'runs' | 'artifacts' | 'diagnostics'
	const ACTIVE_VIEW_KEY = 'assistant.activeView'
	const ACTIVE_WORKFLOW_KEY = 'assistant.activeWorkflowId'
	let activeView = $state<AppView>(
		typeof localStorage !== 'undefined'
			? normalizeView(localStorage.getItem(ACTIVE_VIEW_KEY))
			: 'chat'
	)
	let activeWorkflowId = $state<string | null>(
		typeof localStorage !== 'undefined'
			? localStorage.getItem(ACTIVE_WORKFLOW_KEY)
			: null
	)
	let settings: Settings = $state({
		llmBaseUrl: "",
		llmApiKey: "",
		defaultModel: "",
		contextSize: 0,
		mcpServers: [],
		workspace: "",
		memoryContext: {
			enabled: true,
			limit: 5,
			minScore: 0.35,
			maxChars: 1600,
			timeoutMs: 1800,
		},
	})
	let models = $state<string[]>([])
	let workflows = $state<Workflow[]>([])
	let agents = $state<AgentConfig[]>([])
	let users = $state<UserProfile[]>([])
	let activeUserId = $state("")
	const sessionSnapshot = $derived($sessionStore)
	const sessions = $derived(sessionSnapshot.sessions)
	const activeSessionId = $derived(sessionSnapshot.activeId)
	// Reference equality on the prop tuple — when SvelteKit re-runs `load()`
	// it returns fresh arrays/objects, so simple identity checks catch real
	// updates without the cost (or hash collisions) of stringifying everything.
	let lastSeen: {
		settings: typeof data.settings | null
		models: typeof data.models | null
		workflows: typeof data.workflows | null
		agents: typeof data.agents | null
		users: typeof data.users | null
		activeUserId: string | null
	} = { settings: null, models: null, workflows: null, agents: null, users: null, activeUserId: null }

	$effect(() => {
		if (
			data.settings === lastSeen.settings &&
			data.models === lastSeen.models &&
			data.workflows === lastSeen.workflows &&
			data.agents === lastSeen.agents &&
			data.users === lastSeen.users &&
			data.activeUserId === lastSeen.activeUserId
		) return
		lastSeen = { settings: data.settings, models: data.models, workflows: data.workflows, agents: data.agents, users: data.users, activeUserId: data.activeUserId }
		settings = { ...data.settings }
		models = [...data.models]
		workflows = [...data.workflows]
		agents = [...data.agents]
		users = [...data.users]
		activeUserId = data.activeUserId
	})

	// Load sessions from DB on mount
	$effect(() => {
		sessionStore.load({ archived: showingArchivedSessions })
	})

	function onSettingsSave(updated: Settings) {
		settings = updated
	}

	let magiOpen = $state(false)
	let creating = $state(false)
	let creatingSession = $state(false)
	let showingArchivedSessions = $state(false)
	let sidebarOpen = $state(false)
	let workflowListEl: HTMLElement | null = $state(null)

	$effect(() => {
		if (typeof localStorage !== 'undefined') {
			localStorage.setItem(ACTIVE_VIEW_KEY, activeView)
			if (activeWorkflowId) localStorage.setItem(ACTIVE_WORKFLOW_KEY, activeWorkflowId)
			else localStorage.removeItem(ACTIVE_WORKFLOW_KEY)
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
			await selectWorkflow(wf.id)
		} finally {
			creating = false
		}
	}

	async function deleteWorkflow(id: string) {
		const res = await fetch(`/api/workflows/${id}`, { method: 'DELETE' })
		if (!res.ok) return
		workflows = workflows.filter(w => w.id !== id)
		if (activeWorkflowId === id) activeWorkflowId = null
	}

	async function createSession() {
		creatingSession = true
		activeView = 'chat'
		showingArchivedSessions = false
		closeSidebar()
		try {
			await sessionStore.create()
		} finally {
			creatingSession = false
		}
	}

	function switchSession(id: string) {
		activeView = 'chat'
		sessionStore.update((state) => ({ ...state, activeId: id }))
		closeSidebar()
	}

	async function renameSession(session: { id: string; name: string }, event: MouseEvent) {
		event.stopPropagation()
		const nextName = prompt('Rename chat', session.name)?.trim()
		if (!nextName || nextName === session.name) return
		await sessionStore.rename(session.id, nextName)
	}

	async function archiveSession(id: string, event: MouseEvent) {
		event.stopPropagation()
		const wasLastActive = !showingArchivedSessions && sessions.length <= 1
		await sessionStore.archive(id, !showingArchivedSessions)
		if (wasLastActive) await sessionStore.create()
	}

	async function deleteSession(id: string, event: MouseEvent) {
		event.stopPropagation()
		if (!confirm('Delete this chat and all of its messages?')) return
		const wasLastActive = !showingArchivedSessions && sessions.length <= 1
		await sessionStore.remove(id)
		if (wasLastActive) await sessionStore.create()
	}

	function toggleArchivedSessions() {
		showingArchivedSessions = !showingArchivedSessions
	}

	async function selectWorkflow(id: string) {
		activeView = 'workflows'
		activeWorkflowId = id
		closeSidebar()
		await tick()
		const el = workflowListEl?.querySelector(`[data-workflow-id="${CSS.escape(id)}"]`)
		el?.scrollIntoView({ block: 'start', behavior: 'smooth' })
	}

	function normalizeView(value: string | null): AppView {
		return value === 'workflows' || value === 'tasks' || value === 'pipelines' || value === 'browser' || value === 'vnc' || value === 'skills' || value === 'memory' || value === 'runs' || value === 'artifacts' || value === 'diagnostics'
			? value
			: 'chat'
	}

	function openSettings() {
		settingsOpen = true
		closeSidebar()
	}

	function closeSidebar() {
		sidebarOpen = false
	}

	function setView(view: AppView) {
		activeView = view
		closeSidebar()
	}

	async function switchUser(userId: string) {
		if (!userId || userId === activeUserId) return
		const res = await fetch('/api/users/active', {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({ userId }),
		})
		if (!res.ok) return
		activeUserId = userId
		if (typeof localStorage !== 'undefined') localStorage.removeItem('assistant.activeSessionId')
		location.reload()
	}
</script>

<div class="app">
	<header class="mobile-topbar">
		<button
			class="hamburger"
			aria-label="Open menu"
			aria-expanded={sidebarOpen}
			onclick={() => (sidebarOpen = true)}
		>
			<span></span>
			<span></span>
			<span></span>
		</button>
		<span class="mobile-title">Assistant</span>
	</header>

	{#if sidebarOpen}
		<button class="sidebar-backdrop" aria-label="Close menu" onclick={closeSidebar}></button>
	{/if}

	<aside class="sidebar" class:open={sidebarOpen} aria-label="Primary">
		<div class="brand-block">
			<span class="brand-mark">A</span>
			<div>
				<span class="brand">Assistant</span>
				<span class="brand-sub">local</span>
			</div>
		</div>

		<label class="profile-switcher">
			<span>Profile</span>
			<select value={activeUserId} onchange={(event) => switchUser(event.currentTarget.value)}>
				{#each users as user (user.id)}
					<option value={user.id}>{user.label}</option>
				{/each}
			</select>
		</label>

		<nav class="nav-menu">
			<button class:active={activeView === 'chat'} onclick={() => setView('chat')}>
				<span class="nav-icon">●</span>
				<span>Chat</span>
			</button>
				<div class="submenu" aria-label="Chat sessions">
					<button class="submenu-action" onclick={createSession} disabled={creatingSession}>
						<span class="submenu-mark">+</span>
						<span>{creatingSession ? 'creating…' : 'new chat'}</span>
					</button>
					<button class="submenu-action muted" onclick={toggleArchivedSessions}>
						<span class="submenu-mark">{showingArchivedSessions ? '←' : '□'}</span>
						<span>{showingArchivedSessions ? 'active chats' : 'archived chats'}</span>
					</button>
					{#each sessions as session (session.id)}
						<div
							class="submenu-item"
							class:active={activeView === 'chat' && session.id === activeSessionId}
							title={session.name}
						>
							<button class="session-select" onclick={() => switchSession(session.id)}>
								<span class="submenu-name">{session.name}</span>
								{#if session.latest_message}
									<span class="submenu-meta">{session.latest_message}</span>
								{/if}
							</button>
							<div class="session-actions">
								<button aria-label="Rename chat" title="Rename chat" onclick={(event) => renameSession(session, event)}>✎</button>
								<button
									aria-label={showingArchivedSessions ? 'Unarchive chat' : 'Archive chat'}
									title={showingArchivedSessions ? 'Unarchive chat' : 'Archive chat'}
									onclick={(event) => archiveSession(session.id, event)}
								>
									{showingArchivedSessions ? '↥' : '□'}
								</button>
								<button class="danger" aria-label="Delete chat" title="Delete chat" onclick={(event) => deleteSession(session.id, event)}>×</button>
							</div>
						</div>
					{/each}
					{#if sessions.length === 0}
						<div class="submenu-empty">
							{showingArchivedSessions ? 'no archived chats' : 'no chats'}
						</div>
					{/if}
				</div>

			<button class:active={activeView === 'workflows'} onclick={() => setView('workflows')}>
				<span class="nav-icon">↻</span>
				<span>Workflows</span>
			</button>
			<div class="submenu" aria-label="Workflows">
				<button class="submenu-action" onclick={createWorkflow} disabled={creating}>
					<span class="submenu-mark">+</span>
					<span>{creating ? 'creating…' : 'new workflow'}</span>
				</button>
				{#each workflows as wf (wf.id)}
					<button
						class="submenu-item"
						class:active={activeView === 'workflows' && wf.id === activeWorkflowId}
						onclick={() => selectWorkflow(wf.id)}
						title={wf.name}
					>
						<span class="submenu-name">{wf.name}</span>
						<span class="submenu-meta">{wf.enabled ? 'enabled' : 'disabled'}{wf.schedule ? ` · ${wf.schedule}` : ''}</span>
					</button>
				{/each}
			</div>

			<button class:active={activeView === 'tasks'} onclick={() => setView('tasks')}>
				<span class="nav-icon">T</span>
				<span>Tasks</span>
			</button>
			<button class:active={activeView === 'pipelines'} onclick={() => setView('pipelines')}>
				<span class="nav-icon">P</span>
				<span>Pipelines</span>
			</button>

			<button class:active={activeView === 'memory'} onclick={() => setView('memory')}>
				<span class="nav-icon">◉</span>
				<span>OpenMemory</span>
			</button>
			<button class:active={activeView === 'browser'} onclick={() => setView('browser')}>
				<span class="nav-icon">▣</span>
				<span>Browser</span>
			</button>
			<button class:active={activeView === 'vnc'} onclick={() => setView('vnc')}>
				<span class="nav-icon">▤</span>
				<span>VNC</span>
			</button>
			<button class:active={activeView === 'skills'} onclick={() => setView('skills')}>
				<span class="nav-icon">✦</span>
				<span>Skills</span>
			</button>
			<button class:active={activeView === 'runs'} onclick={() => setView('runs')}>
				<span class="nav-icon">✓</span>
				<span>Runs</span>
			</button>
			<button class:active={activeView === 'artifacts'} onclick={() => setView('artifacts')}>
				<span class="nav-icon">▧</span>
				<span>Artifacts</span>
			</button>
			<button class:active={activeView === 'diagnostics'} onclick={() => setView('diagnostics')}>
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
			<Chat />
		</section>

		{#if activeView === 'runs'}
			<section class="view active">
				<RunsPanel />
			</section>
		{/if}

		{#if activeView === 'memory'}
			<section class="view active">
				<OpenMemoryPanel />
			</section>
		{/if}

		{#if activeView === 'browser'}
			<section class="view active">
				<BrowserPanel />
			</section>
		{/if}

		{#if activeView === 'vnc'}
			<section class="view active">
				<VncPanel />
			</section>
		{/if}

		{#if activeView === 'diagnostics'}
			<section class="view active">
				<DiagnosticsPanel />
			</section>
		{/if}

		{#if activeView === 'skills'}
			<section class="view active">
				<SkillsPanel />
			</section>
		{/if}

		{#if activeView === 'artifacts'}
			<section class="view active">
				<ArtifactsPanel />
			</section>
		{/if}

		{#if activeView === 'tasks'}
			<section class="view active">
				<TasksPanel />
			</section>
		{/if}

		{#if activeView === 'pipelines'}
			<section class="view active">
				<PipelinesPanel />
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
				<div class="wf-list" bind:this={workflowListEl}>
					{#each workflows as wf (wf.id)}
						<div class="workflow-shell" class:selected={wf.id === activeWorkflowId} data-workflow-id={wf.id}>
							<WorkflowBuilder
								workflow={wf}
								onsave={onWorkflowSave}
								ondelete={() => deleteWorkflow(wf.id)}
							/>
						</div>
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

	.mobile-topbar,
	.sidebar-backdrop {
		display: none;
	}

	@media (max-width: 768px) {
		.app {
			grid-template-columns: 1fr;
			grid-template-rows: 48px minmax(0, 1fr) auto;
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

	.mobile-topbar {
		align-items: center;
		gap: 0.75rem;
		padding: 0 0.75rem;
		border-bottom: 1px solid var(--border);
		background: #141414;
	}

	.hamburger {
		display: inline-flex;
		flex-direction: column;
		justify-content: center;
		gap: 4px;
		width: 36px;
		height: 36px;
		background: transparent;
		border: 1px solid var(--border);
		border-radius: 7px;
		cursor: pointer;
		padding: 0 8px;
	}

	.hamburger span {
		display: block;
		height: 2px;
		background: #dff6df;
		border-radius: 1px;
	}

	.mobile-title {
		font-size: 1rem;
		font-weight: bold;
		letter-spacing: 0.1em;
		text-transform: uppercase;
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

	.profile-switcher {
		display: grid;
		gap: 0.35rem;
		padding: 0.75rem;
		border-bottom: 1px solid var(--border);
		color: var(--muted);
		font-size: 0.72rem;
		text-transform: uppercase;
	}

	.profile-switcher select {
		width: 100%;
		min-height: 34px;
		border: 1px solid var(--border);
		border-radius: 7px;
		background: #101610;
		color: var(--text);
		padding: 0 0.55rem;
		font-size: 0.9rem;
		text-transform: none;
	}

	.nav-menu {
		display: flex;
		flex-direction: column;
		gap: 0.2rem;
		padding: 0.6rem;
		overflow-y: auto;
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

	.submenu {
		display: flex;
		flex-direction: column;
		gap: 0.15rem;
		margin: -0.05rem 0 0.45rem 1.1rem;
		padding-left: 0.6rem;
		border-left: 1px solid #263326;
	}

	.submenu button {
		width: 100%;
		background: transparent;
		border: 0;
		color: #858585;
		cursor: pointer;
		font-family: monospace;
		text-align: left;
		border-radius: 6px;
	}

	.submenu button:hover {
		background: #1c1c1c;
		color: var(--text);
	}

	.submenu button.active {
		background: #17251b;
		color: #dff6df;
	}

	.submenu .submenu-item.active {
		background: #17251b;
		color: #dff6df;
	}

	.submenu button:disabled {
		cursor: default;
		opacity: 0.55;
	}

	.submenu-action,
	.submenu-item {
		display: grid;
		gap: 0.35rem;
		padding: 0.35rem 0.45rem;
	}

	.submenu-action {
		grid-template-columns: auto minmax(0, 1fr);
	}

	.submenu-action {
		align-items: center;
		color: #78d381;
	}

	.submenu-action.muted {
		color: #9aa89a;
	}

	.submenu-item {
		grid-template-columns: minmax(0, 1fr) auto;
		align-items: center;
		border-radius: 6px;
		color: #858585;
	}

	.submenu-item:hover {
		background: #1c1c1c;
		color: var(--text);
	}

	.session-select {
		display: block;
		min-width: 0;
		padding: 0;
	}

	.submenu .session-select {
		background: transparent;
		border: 0;
		border-radius: 0;
		color: inherit;
	}

	.session-actions {
		display: flex;
		align-items: center;
		gap: 0.15rem;
		opacity: 0;
		transition: opacity 0.12s ease;
	}

	.submenu-item:hover .session-actions,
	.submenu-item.active .session-actions,
	.session-actions:focus-within {
		opacity: 1;
	}

	.submenu .session-actions button {
		display: inline-grid;
		place-items: center;
		width: 1.35rem;
		height: 1.35rem;
		padding: 0;
		border: 1px solid transparent;
		border-radius: 4px;
		color: #8da08d;
		font-size: 0.78rem;
		text-align: center;
	}

	.submenu .session-actions button:hover {
		border-color: #315031;
		color: #dff6df;
	}

	.submenu .session-actions button.danger {
		color: #d88a8a;
	}

	.submenu-empty {
		padding: 0.45rem;
		color: #5f6f5f;
		font-family: monospace;
		font-size: 0.75rem;
	}

	.submenu-mark {
		color: #78d381;
	}

	.submenu-name,
	.submenu-meta {
		display: block;
		min-width: 0;
		overflow: hidden;
		text-overflow: ellipsis;
		white-space: nowrap;
	}

	.submenu-name {
		font-size: 0.82rem;
	}

	.submenu-meta {
		grid-column: 2;
		color: #5f6f5f;
		font-size: 0.7rem;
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
		.mobile-topbar {
			position: sticky;
			top: 0;
			z-index: 5;
			display: flex;
			grid-row: 1;
		}

		.sidebar-backdrop {
			position: fixed;
			inset: 0;
			z-index: 9;
			display: block;
			background: rgba(0, 0, 0, 0.55);
			border: 0;
			padding: 0;
		}

		.sidebar {
			position: fixed;
			top: 0;
			bottom: 0;
			left: 0;
			z-index: 10;
			width: min(82vw, 320px);
			border-right: 1px solid var(--border);
			border-bottom: 0;
			transform: translateX(-100%);
			transition: transform 0.18s ease;
			box-shadow: 24px 0 40px rgba(0, 0, 0, 0.35);
		}

		.sidebar.open {
			transform: translateX(0);
		}

		.brand-block {
			min-height: auto;
			padding: 0.55rem 0.75rem;
		}

		.profile-switcher {
			padding: 0.6rem 0.75rem;
		}

		.nav-menu {
			flex-direction: column;
			overflow-x: hidden;
			overflow-y: auto;
			padding: 0.6rem;
		}

		.nav-menu button,
		.settings-nav {
			width: 100%;
			flex: initial;
			white-space: nowrap;
		}

		.session-actions {
			opacity: 1;
		}

		.submenu {
			display: flex;
		}

		.sidebar-spacer { display: none; }

		.settings-nav {
			border-top: 1px solid var(--border);
		}

		main {
			grid-column: 1;
			grid-row: 2;
			min-height: calc(100vh - 48px);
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
	.view.active > :global(.diagnostics),
	.view.active > :global(.memory-panel),
	.view.active > :global(.browser-panel),
	.view.active > :global(.vnc-panel),
	.view.active > :global(.definitions-panel) {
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

	.workflow-shell {
		border-left: 3px solid transparent;
	}

	.workflow-shell.selected {
		border-left-color: #78d381;
		background: #101810;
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

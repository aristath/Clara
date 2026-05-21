<script lang="ts">
	import type { PageData } from "./$types"
	import SettingsModal from "$lib/components/SettingsModal.svelte"
	import Chat from "$lib/components/Chat.svelte"
	import RunsPanel from "$lib/components/RunsPanel.svelte"
	import DiagnosticsPanel from "$lib/components/DiagnosticsPanel.svelte"
	import ArtifactsPanel from "$lib/components/ArtifactsPanel.svelte"
	import MemoryPanel from "$lib/components/MemoryPanel.svelte"
	import SkillsPanel from "$lib/components/SkillsPanel.svelte"
	import TasksPanel from "$lib/components/TasksPanel.svelte"
	import BrowserPanel from "$lib/components/BrowserPanel.svelte"
	import VncPanel from "$lib/components/VncPanel.svelte"
	import MagiPanel from "$lib/components/MagiPanel.svelte"
	import AvatarPanel from "$lib/components/AvatarPanel.svelte"
	import AppSidebar from "$lib/components/AppSidebar.svelte"
	import { DEFAULT_ACTIVITY_HEARTBEAT_MS } from "$lib/activity-heartbeat"
	import type { AgentConfig } from "$lib/types/agents"
	import type { DeviceSettings, Settings } from "$lib/types/settings"
	import type { UserProfile } from "$lib/types/user"
	import { ACTIVE_VIEW_KEY, normalizeAppView, type AppView } from "$lib/types/app-view"
	import { sessionStore } from "$lib/store/session"

	let { data }: { data: PageData } = $props()

	let settingsOpen = $state(false)
	let activeView = $state<AppView>(
		typeof localStorage !== 'undefined'
			? normalizeAppView(localStorage.getItem(ACTIVE_VIEW_KEY))
			: 'chat'
	)
	let settings: Settings = $state({
		llmBaseUrl: "",
		llmApiKey: "",
		defaultModel: "",
		activityHeartbeatMs: DEFAULT_ACTIVITY_HEARTBEAT_MS,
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
	let modelContexts = $state<Record<string, number>>({})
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
		modelContexts: typeof data.modelContexts | null
		agents: typeof data.agents | null
		users: typeof data.users | null
		activeUserId: string | null
	} = { settings: null, models: null, modelContexts: null, agents: null, users: null, activeUserId: null }

	$effect(() => {
		if (
			data.settings === lastSeen.settings &&
			data.models === lastSeen.models &&
			data.modelContexts === lastSeen.modelContexts &&
			data.agents === lastSeen.agents &&
			data.users === lastSeen.users &&
			data.activeUserId === lastSeen.activeUserId
		) return
		lastSeen = { settings: data.settings, models: data.models, modelContexts: data.modelContexts, agents: data.agents, users: data.users, activeUserId: data.activeUserId }
		settings = { ...data.settings }
		models = [...data.models]
		modelContexts = { ...data.modelContexts }
		agents = [...data.agents]
		users = [...data.users]
		activeUserId = data.activeUserId
	})

	const activeContextWindow = $derived(
		modelContexts[settings.defaultModel] ?? (settings.contextSize > 0 ? settings.contextSize : null),
	)

	// Load sessions from DB on mount
	$effect(() => {
		sessionStore.load({ archived: showingArchivedSessions })
	})

	function onSettingsSave(updated: Settings) {
		settings = updated
	}

	async function setDefaultModel(model: string) {
		const nextSettings = { ...settings, defaultModel: model }
		const response = await fetch('/api/settings/device', {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify(deviceSettingsFrom(nextSettings)),
		})
		if (!response.ok) throw new Error(await response.text())
		settings = nextSettings
	}

	function deviceSettingsFrom(source: Settings): DeviceSettings {
		const deviceSettings: DeviceSettings = {
			llmBaseUrl: source.llmBaseUrl,
			llmApiKey: source.llmApiKey,
			defaultModel: source.defaultModel,
			activityHeartbeatMs: source.activityHeartbeatMs,
			mcpServers: source.mcpServers,
			toolPermissions: source.toolPermissions,
			toolIntentGuard: source.toolIntentGuard,
			workingMemoryContext: source.workingMemoryContext,
			memoryStore: source.memoryStore,
		}
		if (source.postRunHook) deviceSettings.postRunHook = source.postRunHook
		return deviceSettings
	}

	let creatingSession = $state(false)
	let showingArchivedSessions = $state(false)
	let sidebarOpen = $state(false)

	$effect(() => {
		if (typeof localStorage !== 'undefined') {
			localStorage.setItem(ACTIVE_VIEW_KEY, activeView)
		}
	})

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
		const input = prompt('Rename chat', session.name)
		if (input === null) return
		const nextName = input.trim()
		if (nextName === session.name.trim()) return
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
		if (typeof localStorage !== 'undefined') {
			localStorage.removeItem('clara.activeSessionId')
		}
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
		<span class="mobile-title">Clara</span>
	</header>

	<AppSidebar
		open={sidebarOpen}
		{activeView}
		{users}
		{activeUserId}
		{sessions}
		{activeSessionId}
		{showingArchivedSessions}
		{creatingSession}
		{closeSidebar}
		{setView}
		{openSettings}
		{createSession}
		{switchSession}
		{renameSession}
		{archiveSession}
		{deleteSession}
		{toggleArchivedSessions}
		{switchUser}
	/>

	<main>
		<section class="view chat-view" class:active={activeView === 'chat'}>
			<Chat
				active={activeView === 'chat'}
				contextWindow={activeContextWindow}
				{models}
				defaultModel={settings.defaultModel}
				onModelChange={setDefaultModel}
			/>
		</section>

		{#if activeView === 'runs'}
			<section class="view active">
				<RunsPanel />
			</section>
		{/if}

		{#if activeView === 'memory'}
			<section class="view active">
				<MemoryPanel />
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

		{#if activeView === 'avatar'}
			<section class="view active">
				<AvatarPanel />
			</section>
		{/if}
	</main>

	<MagiPanel />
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

	.mobile-topbar {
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
	.view.active > :global(.avatar-panel),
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

</style>

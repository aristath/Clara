<script lang="ts">
	import type { AppView } from "$lib/types/app-view"

	interface SidebarUser {
		id: string
		label: string
	}

	interface SessionListItem {
		id: string
		name: string
		latest_message?: string | null
	}

	let {
		open,
		activeView,
		users,
		activeUserId,
		sessions,
		activeSessionId,
		showingArchivedSessions,
		creatingSession,
		closeSidebar,
		setView,
		openSettings,
		createSession,
		switchSession,
		renameSession,
		archiveSession,
		deleteSession,
		toggleArchivedSessions,
		switchUser,
	}: {
		open: boolean
		activeView: AppView
		users: SidebarUser[]
		activeUserId: string
		sessions: SessionListItem[]
		activeSessionId: string | null
		showingArchivedSessions: boolean
		creatingSession: boolean
		closeSidebar: () => void
		setView: (view: AppView) => void
		openSettings: () => void
		createSession: () => void | Promise<void>
		switchSession: (id: string) => void
		renameSession: (session: SessionListItem, event: MouseEvent) => void | Promise<void>
		archiveSession: (id: string, event: MouseEvent) => void | Promise<void>
		deleteSession: (id: string, event: MouseEvent) => void | Promise<void>
		toggleArchivedSessions: () => void
		switchUser: (userId: string) => void | Promise<void>
	} = $props()
</script>

{#if open}
	<button class="sidebar-backdrop" aria-label="Close menu" onclick={closeSidebar}></button>
{/if}

<aside class="sidebar" class:open aria-label="Primary">
	<div class="brand-block">
		<span class="brand-mark">A</span>
		<div>
			<span class="brand">Clara</span>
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
			<button class="submenu-action muted" onclick={toggleArchivedSessions}>
				<span class="submenu-mark">{showingArchivedSessions ? '←' : '□'}</span>
				<span>{showingArchivedSessions ? 'active chats' : 'archived chats'}</span>
			</button>
		</div>

		<button class:active={activeView === 'tasks'} onclick={() => setView('tasks')}>
			<span class="nav-icon">P</span>
			<span>Tasks</span>
		</button>

		<button class:active={activeView === 'avatar'} onclick={() => setView('avatar')}>
			<span class="nav-icon">A</span>
			<span>Avatar</span>
		</button>

		<button class:active={activeView === 'memory'} onclick={() => setView('memory')}>
			<span class="nav-icon">◉</span>
			<span>Memory</span>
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

<style>
	.sidebar-backdrop {
		display: none;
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
		display: grid;
		gap: 0.12rem;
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
		color: #aec4ae;
		font-size: 0.84rem;
	}

	.submenu-item.active .submenu-name {
		color: #e7f6e7;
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

	@media (max-width: 768px) {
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
	}
</style>

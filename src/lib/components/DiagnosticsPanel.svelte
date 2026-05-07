<script lang="ts">
	import { onMount } from "svelte"
	import { errorMessage } from "$lib/errors"

	interface DiagnosticsResponse {
		now: number
		uptimeSeconds: number
		settings: {
			defaultModel?: string | null
			postRunHook?: { taskId?: string | null } | null
		}
		llm?: { ok?: boolean }
		defaultModelCapabilities: {
			multimodal?: boolean
			contextWindow?: number | null
			tools?: boolean
		}
		recommendedModels?: {
			fast?: { text?: string | null }
			balanced?: { text?: string | null; vision?: string | null }
			deep?: { text?: string | null }
		}
		mcp?: {
			ok?: boolean
			configured?: number
			connected?: Array<{ name: string; tools: number }>
			error?: string
		}
		tasks?: { ok?: boolean; count?: number }
		memory?: {
			context?: { enabled?: boolean; limit?: number; minScore?: number }
			chatEmbeddings?: {
				coverage?: number
				embeddings?: number
				messages?: number
				pendingReviewMessages?: number
			}
			reviewTask?: { enabled?: boolean; schedule?: string | null }
		}
		disk?: { capacity?: string; available?: string; mount?: string }
	}

	interface SchedulerTrigger {
		type?: string
		schedule?: string
		seconds?: number
	}

	interface SchedulerPolicy {
		runWhen?: string
		priority?: number
	}

	interface SchedulerTask {
		id: string
		taskId: string
		enabled: boolean
		trigger?: SchedulerTrigger
		policy?: SchedulerPolicy
		nextEligibleInMs?: number | null
		state?: {
			status?: string
			consecutiveFailures?: number
			lastError?: string | null
		}
	}

	interface SchedulerQueueItem {
		id: string
		taskId: string
		title?: string | null
		status: string
		scheduleId: string
		priority: number
		dedupeKey?: string | null
		eligibleInMs: number
		ageMs: number
		error?: string | null
	}

	interface SchedulerResponse {
		now: number
		agent?: { busy?: boolean }
		summary?: {
			enabledTasks?: number
			tasks?: number
			activeWork?: number
			queuedWork?: number
			runningWork?: number
			disabledTasks?: number
		}
		tasks?: SchedulerTask[]
		queue?: SchedulerQueueItem[]
	}

	let data = $state<DiagnosticsResponse | null>(null)
	let scheduler = $state<SchedulerResponse | null>(null)
	let error = $state("")
	let loading = $state(false)
	let indexing = $state(false)
	let indexMessage = $state("")
	let notificationPermission = $state(
		typeof Notification === "undefined" ? "unsupported" : Notification.permission,
	)

	onMount(() => {
		void refresh()
	})

	async function refresh() {
		loading = true
		error = ""
		try {
			const [diagRes, schedulerRes] = await Promise.all([
				fetch("/api/diagnostics"),
				fetch("/api/scheduler"),
			])
			if (!diagRes.ok) throw new Error(await diagRes.text())
			if (!schedulerRes.ok) throw new Error(await schedulerRes.text())
			data = await diagRes.json()
			scheduler = await schedulerRes.json()
		} catch (err: unknown) {
			error = errorMessage(err)
		} finally {
			loading = false
		}
	}

	async function requestNotifications() {
		if (typeof Notification === "undefined") return
		notificationPermission = await Notification.requestPermission()
	}

	async function indexChatEmbeddings() {
		indexing = true
		indexMessage = ""
		error = ""
		try {
			const res = await fetch("/api/chat-embeddings/index", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ limit: 1000 }),
			})
			if (!res.ok) throw new Error(await res.text())
			const result = await res.json()
			indexMessage = `indexed ${result.indexed ?? 0}, skipped ${result.skipped ?? 0}`
			await refresh()
		} catch (err: unknown) {
			error = errorMessage(err)
		} finally {
			indexing = false
		}
	}

	function formatAge(ms: number | null | undefined) {
		if (ms === null || ms === undefined) return "n/a"
		const abs = Math.abs(ms)
		const suffix = ms < 0 ? " ago" : ""
		if (abs < 60_000) return `${Math.ceil(abs / 1000)}s${suffix}`
		if (abs < 3_600_000) return `${Math.ceil(abs / 60_000)}m${suffix}`
		return `${Math.ceil(abs / 3_600_000)}h${suffix}`
	}

	function capacityPercent(value: string | undefined): number {
		if (!value) return 0
		const parsed = Number(value.replace("%", ""))
		return Number.isFinite(parsed) ? parsed : 0
	}

	function describeTrigger(trigger: SchedulerTrigger | undefined) {
		if (trigger?.type === "cron") return trigger.schedule ?? "cron"
		if (trigger?.type === "stale_after") return `stale ${formatAge((trigger.seconds ?? 0) * 1000)}`
		return trigger?.type ?? "unknown"
	}

	function describePolicy(policy: SchedulerPolicy | undefined) {
		return `${policy?.runWhen ?? "idle"} · p${policy?.priority ?? 0}`
	}
</script>

<section class="diagnostics">
	<div class="diag-head">
		<span>diagnostics</span>
		<div class="diag-actions">
			<a href="/api/backup">backup</a>
			<button onclick={refresh} disabled={loading}>{loading ? "…" : "refresh"}</button>
		</div>
	</div>
	{#if error}
		<div class="diag-error">{error}</div>
	{:else if data}
		<div class="diag-grid">
			<div>
				<span class="label">Notifications</span>
				<strong class:bad={notificationPermission !== "granted"}>{notificationPermission}</strong>
				{#if notificationPermission === "default"}
					<button class="inline" onclick={requestNotifications}>enable</button>
				{:else}
					<small>background run completion alerts</small>
				{/if}
			</div>
			<div>
				<span class="label">LLM</span>
				<strong class:bad={!data.llm?.ok}>{data.llm?.ok ? "healthy" : "offline"}</strong>
				<small>{data.settings.defaultModel}</small>
			</div>
			<div>
				<span class="label">Model</span>
				<strong>{data.defaultModelCapabilities.multimodal ? "vision" : "text"}</strong>
				<small>{data.defaultModelCapabilities.contextWindow ?? "unknown"} ctx · tools {data.defaultModelCapabilities.tools ? "yes" : "no"}</small>
			</div>
			<div>
				<span class="label">Recommended</span>
				<strong>{data.recommendedModels?.balanced?.text ?? "none"}</strong>
				<small>fast {data.recommendedModels?.fast?.text ?? "none"} · deep {data.recommendedModels?.deep?.text ?? "none"}</small>
			</div>
			<div>
				<span class="label">Vision</span>
				<strong class:bad={!data.recommendedModels?.balanced?.vision}>{data.recommendedModels?.balanced?.vision ?? "none"}</strong>
				<small>best available multimodal model</small>
			</div>
			<div>
				<span class="label">MCP</span>
				<strong class:bad={!data.mcp?.ok}>{data.mcp?.ok ? `${data.mcp?.connected?.length ?? 0}/${data.mcp?.configured ?? 0}` : "error"}</strong>
				<small>{data.mcp?.connected?.map((server) => `${server.name}:${server.tools}`).join(" · ") || data.mcp?.error}</small>
			</div>
			<div>
				<span class="label">Tasks</span>
				<strong class:bad={!data.tasks?.ok}>{data.tasks?.ok ? data.tasks.count : "error"}</strong>
				<small>{data.settings.postRunHook?.taskId ?? "no post-run hook"}</small>
			</div>
			<div>
				<span class="label">Scheduler</span>
				<strong class:bad={scheduler?.agent?.busy}>{scheduler?.agent?.busy ? "busy" : "idle"}</strong>
				<small>{scheduler?.summary?.enabledTasks ?? 0}/{scheduler?.summary?.tasks ?? 0} tasks · {scheduler?.summary?.activeWork ?? 0} active</small>
			</div>
			<div>
				<span class="label">Scheduler Queue</span>
				<strong class:bad={(scheduler?.summary?.runningWork ?? 0) > 0}>{scheduler?.summary?.queuedWork ?? 0} queued</strong>
				<small>{scheduler?.summary?.runningWork ?? 0} running · {scheduler?.summary?.disabledTasks ?? 0} disabled</small>
			</div>
			<div>
				<span class="label">Memory Context</span>
				<strong class:bad={data.memory?.context?.enabled === false}>{data.memory?.context?.enabled === false ? "off" : "on"}</strong>
				<small>{data.memory?.context?.limit ?? 5} memories · score {data.memory?.context?.minScore ?? 0.35}</small>
			</div>
			<div>
				<span class="label">Chat Embeddings</span>
				<strong class:bad={(data.memory?.chatEmbeddings?.coverage ?? 100) < 80}>{data.memory?.chatEmbeddings?.coverage ?? 0}%</strong>
				<small>{data.memory?.chatEmbeddings?.embeddings ?? 0}/{data.memory?.chatEmbeddings?.messages ?? 0} messages · {data.memory?.chatEmbeddings?.pendingReviewMessages ?? 0} pending</small>
				<button class="inline" onclick={indexChatEmbeddings} disabled={indexing}>{indexing ? "indexing…" : "index now"}</button>
				{#if indexMessage}
					<small>{indexMessage}</small>
				{/if}
			</div>
			<div>
				<span class="label">Memory Review</span>
				<strong class:bad={!data.memory?.reviewTask?.enabled}>{data.memory?.reviewTask?.enabled ? "scheduled" : "disabled"}</strong>
				<small>{data.memory?.reviewTask?.schedule ?? "no task"}</small>
			</div>
			<div>
				<span class="label">Disk</span>
				<strong class:bad={capacityPercent(data.disk?.capacity) > 90}>{data.disk?.capacity ?? "?"}</strong>
				<small>{data.disk?.available ?? "?"} free on {data.disk?.mount ?? "?"}</small>
			</div>
			<div>
				<span class="label">Service</span>
				<strong>{Math.floor(data.uptimeSeconds / 60)}m</strong>
				<small>{new Date(data.now).toLocaleString()}</small>
			</div>
		</div>
		{#if scheduler}
			<div class="scheduler-panel">
				<div class="scheduler-head">
					<span>scheduler tasks</span>
					<small>{new Date(scheduler.now).toLocaleTimeString()}</small>
				</div>
				<div class="scheduler-table">
					{#each (scheduler.tasks ?? []).slice(0, 10) as task}
						<div class="scheduler-row">
							<div>
								<strong class:bad={!task.enabled || task.state?.status === "disabled"}>{task.taskId}</strong>
								<small>{task.id}</small>
							</div>
							<div>
								<span class="pill">{task.state?.status ?? "unknown"}</span>
								<small>{describeTrigger(task.trigger)}</small>
							</div>
							<div>
								<span>{task.nextEligibleInMs === null ? "no eligibility" : formatAge(task.nextEligibleInMs)}</span>
								<small>{describePolicy(task.policy)}</small>
							</div>
							<div>
								<span>{task.state?.consecutiveFailures ?? 0} failures</span>
								<small>{task.state?.lastError ?? "ok"}</small>
							</div>
						</div>
					{/each}
					{#if (scheduler.tasks ?? []).length === 0}
						<div class="scheduler-empty">no scheduler tasks recorded yet</div>
					{/if}
				</div>
				{#if (scheduler.queue ?? []).length > 0}
					<div class="scheduler-head sub">
						<span>queue</span>
						<small>{scheduler.queue?.length ?? 0} recent items</small>
					</div>
					<div class="scheduler-table queue">
						{#each (scheduler.queue ?? []).slice(0, 8) as item}
							<div class="scheduler-row">
								<div>
									<strong>{item.title ?? item.taskId}</strong>
									<small>{item.id}</small>
								</div>
								<div>
									<span class="pill">{item.status}</span>
									<small>{item.scheduleId}</small>
								</div>
								<div>
									<span>p{item.priority}</span>
									<small>{item.dedupeKey ?? (item.eligibleInMs <= 0 ? "eligible" : `in ${formatAge(item.eligibleInMs)}`)}</small>
								</div>
								<div>
									<span>{formatAge(item.ageMs)} ago</span>
									<small>{item.error ?? "ok"}</small>
								</div>
							</div>
						{/each}
					</div>
				{/if}
			</div>
		{/if}
	{/if}
</section>

<style>
	.diagnostics {
		border-top: 1px solid #33402a;
		background: var(--surface);
		font-family: monospace;
	}
	.diag-head {
		display: flex;
		align-items: center;
		justify-content: space-between;
		padding: 0.45rem 0.75rem;
		border-bottom: 1px solid #33402a;
		color: var(--muted);
		text-transform: uppercase;
		letter-spacing: 0.08em;
	}
	.diag-actions {
		display: flex;
		gap: 0.4rem;
		align-items: center;
	}
	.diag-head button,
	.diag-head a {
		background: transparent;
		border: 1px solid #33402a;
		color: var(--text);
		padding: 0.2rem 0.45rem;
		cursor: pointer;
		text-decoration: none;
		text-transform: none;
		letter-spacing: 0;
	}
	button.inline {
		background: transparent;
		border: 1px solid #33402a;
		color: var(--text);
		padding: 0.2rem 0.45rem;
		cursor: pointer;
	}
	.diag-grid {
		display: grid;
		grid-template-columns: repeat(3, minmax(0, 1fr));
		gap: 0.6rem;
		padding: 0.75rem;
	}
	.diag-grid > div {
		border: 1px solid #1f2a19;
		padding: 0.55rem;
		min-width: 0;
	}
	.label,
	small {
		display: block;
		color: var(--muted);
		overflow: hidden;
		text-overflow: ellipsis;
		white-space: nowrap;
	}
	.label {
		font-size: 0.72rem;
		text-transform: uppercase;
		margin-bottom: 0.25rem;
	}
	strong {
		display: block;
		color: #78d381;
		margin-bottom: 0.15rem;
	}
	strong.bad,
	.diag-error {
		color: #ff7b7b;
	}
	.diag-error { padding: 0.75rem; }
	.scheduler-panel {
		border-top: 1px solid #33402a;
		padding: 0.75rem;
	}
	.scheduler-head {
		display: flex;
		justify-content: space-between;
		gap: 1rem;
		color: var(--muted);
		text-transform: uppercase;
		letter-spacing: 0.08em;
		margin-bottom: 0.45rem;
	}
	.scheduler-head.sub {
		margin-top: 0.9rem;
	}
	.scheduler-table {
		border: 1px solid #1f2a19;
	}
	.scheduler-row {
		display: grid;
		grid-template-columns: minmax(11rem, 1.2fr) minmax(7rem, 0.7fr) minmax(8rem, 0.7fr) minmax(9rem, 1fr);
		gap: 0.6rem;
		padding: 0.5rem;
		border-bottom: 1px solid #1f2a19;
		align-items: start;
	}
	.scheduler-row:last-child {
		border-bottom: 0;
	}
	.scheduler-row > div {
		min-width: 0;
	}
	.pill {
		display: inline-block;
		border: 1px solid #33402a;
		padding: 0.08rem 0.35rem;
		color: var(--text);
	}
	.scheduler-empty {
		padding: 0.65rem;
		color: var(--muted);
	}
	@media (max-width: 768px) {
		.diag-grid { grid-template-columns: 1fr; }
		.scheduler-row { grid-template-columns: 1fr; }
	}
</style>

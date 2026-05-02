<script lang="ts">
	let data = $state<any>(null)
	let error = $state("")
	let loading = $state(false)
	let indexing = $state(false)
	let indexMessage = $state("")
	let notificationPermission = $state(
		typeof Notification === "undefined" ? "unsupported" : Notification.permission,
	)

	$effect(() => { void refresh() })

	async function refresh() {
		loading = true
		error = ""
		try {
			const res = await fetch("/api/diagnostics")
			if (!res.ok) throw new Error(await res.text())
			data = await res.json()
		} catch (err: any) {
			error = err.message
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
		} catch (err: any) {
			error = err.message
		} finally {
			indexing = false
		}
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
				<strong class:bad={!data.mcp?.ok}>{data.mcp?.ok ? `${data.mcp.connected.length}/${data.mcp.configured}` : "error"}</strong>
				<small>{data.mcp?.connected?.map((server: any) => `${server.name}:${server.tools}`).join(" · ") || data.mcp?.error}</small>
			</div>
			<div>
				<span class="label">Workflows</span>
				<strong class:bad={!data.workflows?.ok}>{data.workflows?.ok ? data.workflows.count : "error"}</strong>
				<small>{data.settings.postRunHook?.workflowId ?? "no post-run hook"}</small>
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
				<strong class:bad={!data.memory?.reviewWorkflow?.enabled}>{data.memory?.reviewWorkflow?.enabled ? "scheduled" : "disabled"}</strong>
				<small>{data.memory?.reviewWorkflow?.schedule ?? "no workflow"}</small>
			</div>
			<div>
				<span class="label">Disk</span>
				<strong class:bad={data.disk?.capacity?.replace("%", "") > 90}>{data.disk?.capacity ?? "?"}</strong>
				<small>{data.disk?.available ?? "?"} free on {data.disk?.mount ?? "?"}</small>
			</div>
			<div>
				<span class="label">Service</span>
				<strong>{Math.floor(data.uptimeSeconds / 60)}m</strong>
				<small>{new Date(data.now).toLocaleString()}</small>
			</div>
		</div>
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
	@media (max-width: 768px) {
		.diag-grid { grid-template-columns: 1fr; }
	}
</style>

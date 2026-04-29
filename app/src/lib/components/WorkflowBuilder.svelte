<script lang="ts">
	import {
		SvelteFlow,
		Controls,
		Background,
		BackgroundVariant,
		type Node,
		type Edge,
	} from "@xyflow/svelte"
	import "@xyflow/svelte/dist/style.css"
	import PromptNode    from "./nodes/PromptNode.svelte"
	import ConditionNode from "./nodes/ConditionNode.svelte"
	import LoopNode      from "./nodes/LoopNode.svelte"
	import type { Workflow, WorkflowNode, WorkflowEdge, LoopNodeConfig } from "$lib/types/workflow"
	import type { ExecutionEvent } from "$lib/server/executor"

	const nodeTypes = { prompt: PromptNode, condition: ConditionNode, loop: LoopNode }

	let {
		workflow,
		onsave,
		onback,
	}: {
		workflow: Workflow
		onsave: (w: Workflow) => void
		onback: () => void
	} = $props()

	// ── Format converters ─────────────────────────────────────────────────────

	function toFlowNodes(wfNodes: WorkflowNode[]): Node[] {
		return wfNodes.map((n) => {
			if (n.type === "prompt") {
				const c = n.config as any
				return { id: n.id, type: "prompt", position: n.position, data: { label: n.label, prompt: c.prompt ?? "" } }
			}
			if (n.type === "condition") {
				const c = n.config as any
				return { id: n.id, type: "condition", position: n.position, data: { label: n.label, question: c.question ?? "" } }
			}
			const c = n.config as LoopNodeConfig
			return { id: n.id, type: "loop", position: n.position, data: { label: n.label, stepId: c.stepId ?? "", parseAs: c.parseAs ?? "json-array", bodyNodeCount: c.body?.nodes?.length ?? 0 } }
		})
	}

	function toFlowEdges(wfEdges: WorkflowEdge[]): Edge[] {
		return wfEdges.map((e) => ({ id: e.id, source: e.source, target: e.target, sourceHandle: e.sourceHandle ?? null }))
	}

	const VALID_TYPES = ["prompt", "condition", "loop"] as const
	type NodeType = typeof VALID_TYPES[number]

	function fromFlowNodes(flowNodes: Node[], wfSource: WorkflowNode[]): WorkflowNode[] {
		const out: WorkflowNode[] = []
		for (const n of flowNodes) {
			if (!VALID_TYPES.includes(n.type as NodeType)) continue
			const type = n.type as NodeType
			const base = { id: n.id, type, label: String(n.data.label ?? ""), position: n.position }
			if (type === "prompt") {
				out.push({ ...base, type: "prompt", config: { prompt: String(n.data.prompt ?? "") } })
			} else if (type === "condition") {
				out.push({ ...base, type: "condition", config: { question: String(n.data.question ?? "") } })
			} else {
				const existing = wfSource.find((w) => w.id === n.id)
				const existingBody = existing?.type === "loop" ? (existing.config as LoopNodeConfig).body : { nodes: [], edges: [] }
				const pa = String(n.data.parseAs ?? "json-array")
				out.push({ ...base, type: "loop", config: { stepId: String(n.data.stepId ?? ""), parseAs: (pa === "lines" ? "lines" : "json-array") as "lines" | "json-array", body: existingBody } })
			}
		}
		return out
	}

	function fromFlowEdges(flowEdges: Edge[]): WorkflowEdge[] {
		return flowEdges.map((e) => ({
			id: e.id, source: e.source, target: e.target,
			...(e.sourceHandle ? { sourceHandle: e.sourceHandle as "true" | "false" } : {}),
		}))
	}

	// ── View state ────────────────────────────────────────────────────────────
	// viewNodes/viewEdges always represent the currently visible canvas.
	// drillStack saves parent context when drilling into a loop body.

	interface DrillFrame {
		loopNodeId: string
		label: string
		parentNodes: Node[]
		parentEdges: Edge[]
		parentWfNodes: WorkflowNode[]   // nodes of the parent level (for writing body back on drill-out)
		bodyWfNodes: WorkflowNode[]     // nodes of the body we entered (for nested drill-in + drillOut serialization)
	}

	let viewNodes = $state<Node[]>(toFlowNodes(workflow.nodes))
	let viewEdges = $state<Edge[]>(toFlowEdges(workflow.edges))
	let drillStack = $state<DrillFrame[]>([])
	let selectedId = $state<string | null>(null)

	let name     = $state(workflow.name)
	let schedule = $state(workflow.schedule ?? "")

	let isRoot       = $derived(drillStack.length === 0)
	let selectedNode = $derived(viewNodes.find((n) => n.id === selectedId) ?? null)

	let breadcrumb = $derived([
		{ label: name || "Workflow", depth: 0 },
		...drillStack.map((f, i) => ({ label: f.label, depth: i + 1 })),
	])

	// ── Node mutations ────────────────────────────────────────────────────────

	function addNode(type: "prompt" | "condition" | "loop") {
		const id = crypto.randomUUID()
		const label = type === "prompt" ? "Prompt" : type === "condition" ? "Condition" : "Loop"
		const data: Record<string, unknown> =
			type === "prompt"    ? { label, prompt: "" } :
			type === "condition" ? { label, question: "" } :
			                       { label, stepId: "", parseAs: "json-array", bodyNodeCount: 0 }
		viewNodes = [...viewNodes, { id, type, position: { x: 220 + Math.random() * 80, y: 80 + viewNodes.length * 140 }, data }]
		selectedId = id
	}

	function deleteSelected() {
		if (!selectedId) return
		viewNodes = viewNodes.filter((n) => n.id !== selectedId)
		viewEdges = viewEdges.filter((e) => e.source !== selectedId && e.target !== selectedId)
		selectedId = null
	}

	function updateSelected(patch: Record<string, unknown>) {
		if (!selectedId) return
		viewNodes = viewNodes.map((n) => n.id === selectedId ? { ...n, data: { ...n.data, ...patch } } : n)
	}

	// ── Drill in/out ──────────────────────────────────────────────────────────

	function drillIn(node: Node) {
		if (node.type !== "loop") return

		// Serialize current view first so any in-progress edits are captured
		const wfSource = isRoot ? workflow.nodes : drillStack[drillStack.length - 1].bodyWfNodes
		const currentWfNodes = fromFlowNodes(viewNodes, wfSource)
		const wfNode = currentWfNodes.find((n) => n.id === node.id)
		const body = wfNode?.type === "loop" ? (wfNode.config as LoopNodeConfig).body : { nodes: [], edges: [] }

		drillStack = [...drillStack, {
			loopNodeId: node.id,
			label: String(node.data.label ?? "Loop"),
			parentNodes: viewNodes,
			parentEdges: viewEdges,
			parentWfNodes: currentWfNodes,
			bodyWfNodes: body.nodes,
		}]
		viewNodes = toFlowNodes(body.nodes)
		viewEdges = toFlowEdges(body.edges)
		selectedId = null
	}

	function drillOut() {
		if (!drillStack.length) return
		const frame = drillStack[drillStack.length - 1]

		// Serialize body and write it back into the parent's loop node
		const bodyWfNodes = fromFlowNodes(viewNodes, frame.bodyWfNodes)
		const bodyWfEdges = fromFlowEdges(viewEdges)

		const updatedParentNodes = frame.parentNodes.map((n) =>
			n.id === frame.loopNodeId
				? { ...n, data: { ...n.data, bodyNodeCount: bodyWfNodes.length } }
				: n
		)

		// Also persist into workflow.nodes so save() picks it up
		workflow = {
			...workflow,
			nodes: workflow.nodes.map((n) => {
				if (n.id !== frame.loopNodeId || n.type !== "loop") return n
				const c = n.config as LoopNodeConfig
				return { ...n, config: { ...c, body: { nodes: bodyWfNodes, edges: bodyWfEdges } } }
			}),
		}

		viewNodes = updatedParentNodes
		viewEdges = frame.parentEdges
		drillStack = drillStack.slice(0, -1)
		selectedId = null
	}

	function drillOutTo(depth: number) {
		while (drillStack.length > depth) drillOut()
	}

	// ── Save ──────────────────────────────────────────────────────────────────

	let saving   = $state(false)
	let saveError = $state("")

	// Build the full workflow from current canvas state without mutating view state.
	// Works whether at root level or drilled inside a loop body.
	function buildWorkflow(): Workflow {
		const wfSource = drillStack.length > 0 ? drillStack[drillStack.length - 1].bodyWfNodes : workflow.nodes
		let innerNodes = fromFlowNodes(viewNodes, wfSource)
		let innerEdges = fromFlowEdges(viewEdges)

		for (let i = drillStack.length - 1; i >= 0; i--) {
			const frame = drillStack[i]
			const parentWfNodes = fromFlowNodes(frame.parentNodes, frame.parentWfNodes).map((n) => {
				if (n.id !== frame.loopNodeId || n.type !== "loop") return n
				const c = n.config as LoopNodeConfig
				return { ...n, config: { ...c, body: { nodes: innerNodes, edges: innerEdges } } }
			})
			innerNodes = parentWfNodes
			innerEdges = fromFlowEdges(frame.parentEdges)
		}

		return {
			...workflow,
			name,
			schedule: schedule.trim() || null,
			nodes: innerNodes,
			edges: innerEdges,
			updatedAt: new Date().toISOString(),
		}
	}

	async function save() {
		saving = true
		saveError = ""
		try {
			const updated = buildWorkflow()
			const res = await fetch(`/api/workflows/${workflow.id}`, {
				method: "PUT",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify(updated),
			})
			if (!res.ok) throw new Error(await res.text())
			const saved: Workflow = await res.json()
			workflow = saved
			onsave(saved)
		} catch (err: any) {
			saveError = err.message
		} finally {
			saving = false
		}
	}

	// ── Run ───────────────────────────────────────────────────────────────────

	type RunStatus = "idle" | "running" | "done" | "error"
	let runStatus = $state<RunStatus>("idle")
	let runError  = $state("")
	let runLog    = $state<string[]>([])

	async function run() {
		await save()
		runStatus = "running"
		runError  = ""
		runLog    = []
		viewNodes = viewNodes.map((n) => ({ ...n, data: { ...n.data, executionState: undefined, executionOutput: undefined } }))

		try {
			const res = await fetch(`/api/workflows/${workflow.id}/run`, { method: "POST" })
			if (!res.ok) throw new Error(await res.text())

			const reader  = res.body!.getReader()
			const decoder = new TextDecoder()
			let   buffer  = ""

			while (true) {
				const { done, value } = await reader.read()
				if (done) break
				buffer += decoder.decode(value, { stream: true })
				const lines = buffer.split("\n")
				buffer = lines.pop() ?? ""
				for (const line of lines) {
					if (!line.startsWith("data: ")) continue
					handleEvent(JSON.parse(line.slice(6)) as ExecutionEvent | { type: "error"; error: string })
				}
			}
		} catch (err: any) {
			runStatus = "error"
			runError  = err.message
		}
	}

	function handleEvent(event: ExecutionEvent | { type: "error"; error: string }) {
		switch (event.type) {
			case "node:start":
				runLog = [...runLog, `▶ ${event.label}`]
				viewNodes = viewNodes.map((n) => n.id === event.id ? { ...n, data: { ...n.data, executionState: "running", executionOutput: undefined } } : n)
				break
			case "node:complete":
				runLog = [...runLog, `✓ ${event.label}`]
				viewNodes = viewNodes.map((n) => n.id === event.id ? { ...n, data: { ...n.data, executionState: "completed", executionOutput: event.output } } : n)
				break
			case "node:skip":
				viewNodes = viewNodes.map((n) => n.id === event.id ? { ...n, data: { ...n.data, executionState: "skipped" } } : n)
				break
			case "node:error":
				runLog = [...runLog, `✗ ${event.label}: ${event.error}`]
				viewNodes = viewNodes.map((n) => n.id === event.id ? { ...n, data: { ...n.data, executionState: "error", executionOutput: event.error } } : n)
				runStatus = "error"
				runError  = event.error
				break
			case "done":
				runStatus = "done"
				runLog    = [...runLog, "— done —"]
				break
			case "error":
				runStatus = "error"
				runError  = (event as any).error
				break
		}
	}

	// ── Double-click drill-in ─────────────────────────────────────────────────

	function handleCanvasDblClick(e: MouseEvent) {
		const nodeEl = (e.target as HTMLElement).closest(".svelte-flow__node")
		if (!nodeEl) return
		const nodeId = nodeEl.getAttribute("data-id")
		if (!nodeId) return
		const node = viewNodes.find((n) => n.id === nodeId)
		if (node?.type === "loop") drillIn(node)
	}

	// ── Keyboard ──────────────────────────────────────────────────────────────

	function onKeyDown(e: KeyboardEvent) {
		const tag = (e.target as HTMLElement).tagName
		if (tag === "INPUT" || tag === "TEXTAREA") return
		if ((e.key === "Delete" || e.key === "Backspace") && selectedId) deleteSelected()
		if (e.key === "Escape" && drillStack.length) drillOut()
	}
</script>

<!-- svelte-ignore a11y_no_noninteractive_element_interactions -->
<div class="builder" role="region" onkeydown={onKeyDown}>

	<div class="toolbar">
		{#if isRoot}
			<button class="secondary" onclick={onback}>← Back</button>
			<input class="name-input" bind:value={name} placeholder="Workflow name" />
		{:else}
			<nav class="breadcrumb">
				{#each breadcrumb as crumb, i}
					{#if i > 0}<span class="sep">›</span>{/if}
					<button class="crumb" class:active={i === breadcrumb.length - 1} onclick={() => drillOutTo(i)}>
						{crumb.label}
					</button>
				{/each}
			</nav>
		{/if}
		<div class="spacer"></div>
		<button onclick={() => addNode("prompt")}>+ Prompt</button>
		<button onclick={() => addNode("condition")}>+ Condition</button>
		<button onclick={() => addNode("loop")}>+ Loop</button>
		{#if selectedId}
			<button class="danger" onclick={deleteSelected}>Delete</button>
		{/if}
		{#if isRoot}
			<button onclick={save} disabled={saving}>{saving ? "Saving…" : "Save"}</button>
			<button class="run-btn" onclick={run} disabled={runStatus === "running"}>
				{runStatus === "running" ? "Running…" : "▶ Run"}
			</button>
		{:else}
			<button onclick={drillOut}>← Done</button>
		{/if}
	</div>

	{#if saveError}
		<div class="banner error">{saveError}</div>
	{/if}
	{#if runStatus === "error" && runError}
		<div class="banner error">Run error: {runError}</div>
	{/if}
	{#if runStatus === "done"}
		<div class="banner ok">Run complete</div>
	{/if}

	<div class="canvas-wrap" ondblclick={handleCanvasDblClick}>
		<SvelteFlow
			bind:nodes={viewNodes}
			bind:edges={viewEdges}
			{nodeTypes}
			fitView
			onnodeclick={({ node }) => (selectedId = node.id)}
			onpaneclick={() => (selectedId = null)}
		>
			<Controls />
			<Background variant={BackgroundVariant.Dots} gap={20} size={1} patternColor="#2a2a2a" />
		</SvelteFlow>

		{#if selectedNode}
			{@const node = selectedNode}
			<div class="panel">
				<div class="panel-header">
					<span>{node.type === "prompt" ? "Prompt" : node.type === "condition" ? "Condition" : "Loop"}</span>
					<button class="icon-btn" onclick={() => (selectedId = null)}>✕</button>
				</div>

				<label>
					<span>Label</span>
					<input
						value={String(node.data.label ?? "")}
						oninput={(e) => updateSelected({ label: (e.target as HTMLInputElement).value })}
					/>
				</label>

				{#if node.type === "prompt"}
					<label>
						<span>Prompt</span>
						<textarea
							rows="8"
							value={String(node.data.prompt ?? "")}
							oninput={(e) => updateSelected({ prompt: (e.target as HTMLTextAreaElement).value })}
							placeholder="What should the AI do? Reference prior outputs as: node-id.output"
						></textarea>
					</label>
					{#if node.data.executionOutput}
						<div class="output-section">
							<span class="output-label">Last output</span>
							<div class="output-box">{node.data.executionOutput}</div>
						</div>
					{/if}

				{:else if node.type === "condition"}
					<label>
						<span>Question</span>
						<textarea
							rows="4"
							value={String(node.data.question ?? "")}
							oninput={(e) => updateSelected({ question: (e.target as HTMLTextAreaElement).value })}
							placeholder="Yes/no question the AI will evaluate"
						></textarea>
					</label>
					<p class="hint">Left → <strong style="color:var(--primary)">yes</strong> · Right → <strong style="color:var(--error)">no</strong></p>
					{#if node.data.executionOutput}
						<div class="output-box small">→ {node.data.executionOutput}</div>
					{/if}

				{:else if node.type === "loop"}
					<label>
						<span>Source step ID</span>
						<input
							value={String(node.data.stepId ?? "")}
							oninput={(e) => updateSelected({ stepId: (e.target as HTMLInputElement).value })}
							placeholder="Node ID whose output to iterate"
						/>
					</label>
					<label>
						<span>Parse output as</span>
						<select
							value={String(node.data.parseAs ?? "json-array")}
							onchange={(e) => updateSelected({ parseAs: (e.target as HTMLSelectElement).value })}
						>
							<option value="json-array">JSON array</option>
							<option value="lines">Lines</option>
						</select>
					</label>
					<button onclick={() => drillIn(node)}>Edit loop body →</button>
				{/if}

				<div class="panel-footer">
					<span class="node-id">id: {node.id}</span>
					<button class="danger small" onclick={deleteSelected}>Delete</button>
				</div>
			</div>
		{/if}

		{#if runLog.length > 0}
			<div class="run-log">
				{#each runLog as entry}
					<div class="log-entry">{entry}</div>
				{/each}
			</div>
		{/if}
	</div>

	<div class="status-bar">
		{#if isRoot}
			<label class="schedule-label">
				<span>Schedule (cron)</span>
				<input bind:value={schedule} placeholder="e.g. 0 9 * * *" />
			</label>
		{:else}
			<span class="hint-bar">Inside loop body — use <code>{"{{item}}"}</code> for the current iteration value</span>
		{/if}
		<span class="node-count">{viewNodes.length} node{viewNodes.length !== 1 ? "s" : ""} · {viewEdges.length} edge{viewEdges.length !== 1 ? "s" : ""}</span>
	</div>
</div>

<style>
	.builder { display: flex; flex-direction: column; height: 100%; overflow: hidden; outline: none; }

	/* Toolbar */
	.toolbar {
		display: flex; align-items: center; gap: 0.4rem;
		padding: 0.5rem 0.75rem;
		border-bottom: 1px solid var(--border);
		background: var(--surface);
		flex-shrink: 0;
	}
	.spacer { flex: 1; }
	.name-input {
		background: transparent; border: none; border-bottom: 1px solid var(--border);
		color: var(--text); font-family: inherit; font-size: 0.9rem; font-weight: bold;
		padding: 0.2rem 0.3rem; width: 200px;
	}
	.name-input:focus { outline: none; border-bottom-color: var(--primary); }

	.breadcrumb { display: flex; align-items: center; gap: 0.3rem; }
	.sep { color: var(--muted); font-size: 0.8rem; }
	.crumb {
		background: none; border: none; color: var(--muted);
		cursor: pointer; font-family: inherit; font-size: 0.82rem; padding: 0;
	}
	.crumb.active { color: var(--text); cursor: default; }
	.crumb:not(.active):hover { color: var(--text); }

	button {
		background: var(--surface); border: 1px solid var(--border); color: var(--text);
		padding: 0.3rem 0.7rem; border-radius: 4px; cursor: pointer;
		font-family: inherit; font-size: 0.8rem; white-space: nowrap;
	}
	button:hover:not(:disabled) { border-color: var(--text); }
	button:disabled { opacity: 0.5; cursor: default; }
	button.secondary { color: var(--muted); }
	button.danger { border-color: var(--error); color: var(--error); }
	button.small { font-size: 0.75rem; padding: 0.2rem 0.5rem; }
	button.icon-btn { border: none; background: none; color: var(--muted); padding: 0.1rem 0.3rem; }
	button.run-btn { border-color: var(--primary); color: var(--primary); }

	/* Banners */
	.banner { padding: 0.35rem 0.75rem; font-size: 0.8rem; flex-shrink: 0; }
	.banner.error { background: color-mix(in srgb, var(--error) 12%, transparent); color: var(--error); }
	.banner.ok    { background: color-mix(in srgb, var(--primary) 12%, transparent); color: var(--primary); }

	/* Canvas */
	.canvas-wrap { flex: 1; position: relative; overflow: hidden; }
	.canvas-wrap :global(.svelte-flow) { background: var(--bg); }

	/* Panel */
	.panel {
		position: absolute; top: 0.75rem; right: 0.75rem; width: 280px;
		background: var(--surface); border: 1px solid var(--border); border-radius: 6px;
		display: flex; flex-direction: column; gap: 0.75rem; padding: 0.75rem;
		z-index: 10; font-size: 0.8rem; max-height: calc(100% - 1.5rem); overflow-y: auto;
	}
	.panel-header { display: flex; justify-content: space-between; align-items: center; font-weight: bold; }

	label { display: flex; flex-direction: column; gap: 0.3rem; }
	label > span { font-size: 0.7rem; text-transform: uppercase; letter-spacing: 0.05em; color: var(--muted); }
	input, textarea, select {
		background: var(--bg); border: 1px solid var(--border); color: var(--text);
		padding: 0.4rem 0.5rem; border-radius: 4px; font-family: inherit; font-size: 0.8rem;
		width: 100%; box-sizing: border-box; resize: vertical;
	}
	input:focus, textarea:focus, select:focus { outline: 1px solid var(--primary); border-color: var(--primary); }

	.output-section { display: flex; flex-direction: column; gap: 0.3rem; }
	.output-label { font-size: 0.7rem; text-transform: uppercase; letter-spacing: 0.05em; color: var(--muted); }
	.output-box {
		background: var(--bg); border: 1px solid var(--border); border-radius: 4px;
		padding: 0.4rem 0.5rem; font-size: 0.78rem; color: var(--text);
		max-height: 160px; overflow-y: auto; white-space: pre-wrap; word-break: break-word;
	}
	.output-box.small { max-height: 60px; font-size: 0.75rem; }
	.hint { color: var(--muted); font-size: 0.75rem; line-height: 1.4; margin: 0; }
	.panel-footer { display: flex; justify-content: space-between; align-items: center; padding-top: 0.25rem; border-top: 1px solid var(--border); }
	.node-id { color: var(--muted); font-size: 0.68rem; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; max-width: 160px; }

	/* Run log */
	.run-log {
		position: absolute; bottom: 0.75rem; left: 0.75rem; width: 260px;
		background: var(--surface); border: 1px solid var(--border); border-radius: 6px;
		padding: 0.5rem 0.6rem; z-index: 10; max-height: 180px; overflow-y: auto;
		display: flex; flex-direction: column; gap: 0.2rem;
	}
	.log-entry { font-size: 0.75rem; color: var(--muted); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }

	/* Status bar */
	.status-bar {
		display: flex; align-items: center; gap: 1rem;
		padding: 0.4rem 0.75rem; border-top: 1px solid var(--border);
		background: var(--surface); flex-shrink: 0;
	}
	.schedule-label { display: flex; align-items: center; gap: 0.5rem; flex: 1; }
	.schedule-label span { font-size: 0.7rem; text-transform: uppercase; letter-spacing: 0.05em; color: var(--muted); white-space: nowrap; }
	.schedule-label input { flex: 1; font-size: 0.78rem; padding: 0.25rem 0.4rem; }
	.hint-bar { flex: 1; font-size: 0.75rem; color: var(--muted); }
	code { background: var(--bg); padding: 0.1rem 0.25rem; border-radius: 3px; font-size: 0.72rem; }
	.node-count { font-size: 0.75rem; color: var(--muted); white-space: nowrap; }
</style>

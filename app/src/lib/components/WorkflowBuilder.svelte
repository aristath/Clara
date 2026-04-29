<script lang="ts">
	import { untrack } from 'svelte'
	import { buildLayout, type LayoutItem } from '$lib/workflow-layout'
	import type { Workflow, WorkflowNode, WorkflowEdge, LoopNodeConfig, PromptNodeConfig, ConditionNodeConfig } from '$lib/types/workflow'
	import type { ExecutionEvent } from '$lib/server/executor'

	let {
		workflow,
		onsave,
		ondelete,
	}: {
		workflow: Workflow
		onsave: (w: Workflow) => void
		ondelete: () => void
	} = $props()

	// ── Editable state ───────────────────────────────────────────────────────

	let name     = $state(untrack(() => workflow.name))
	let schedule = $state(untrack(() => workflow.schedule ?? ''))
	let enabled  = $state(untrack(() => workflow.enabled))
	let nodes    = $state<WorkflowNode[]>(untrack(() => $state.snapshot(workflow.nodes) as WorkflowNode[]))
	let edges    = $state<WorkflowEdge[]>(untrack(() => $state.snapshot(workflow.edges) as WorkflowEdge[]))
	let loadedId = $state(untrack(() => workflow.id))

	$effect(() => {
		if (workflow.id === loadedId) return
		loadedId = workflow.id
		name     = workflow.name
		schedule = workflow.schedule ?? ''
		enabled  = workflow.enabled
		nodes    = $state.snapshot(workflow.nodes) as WorkflowNode[]
		edges    = $state.snapshot(workflow.edges) as WorkflowEdge[]
	})

	let layout = $derived(buildLayout(nodes, edges))

	// ── UI mode ──────────────────────────────────────────────────────────────

	let editing    = $state(false)
	let selectedId = $state<string | null>(null)

	function openEdit() {
		editing = true
	}

	function cancelEdit() {
		name     = workflow.name
		schedule = workflow.schedule ?? ''
		enabled  = workflow.enabled
		nodes    = $state.snapshot(workflow.nodes) as WorkflowNode[]
		edges    = $state.snapshot(workflow.edges) as WorkflowEdge[]
		editing  = false
		selectedId = null
	}

	// ── Execution state ──────────────────────────────────────────────────────

	let execState = $state(new Map<string, { status: 'running'|'completed'|'skipped'|'error'; output?: string }>())

	// ── Recursive node helpers ───────────────────────────────────────────────

	function findNode(haystack: WorkflowNode[], id: string): WorkflowNode | null {
		for (const n of haystack) {
			if (n.id === id) return n
			if (n.type === 'loop') {
				const found = findNode((n.config as LoopNodeConfig).body.nodes, id)
				if (found) return found
			}
		}
		return null
	}

	function updateNode(haystack: WorkflowNode[], id: string, fn: (n: WorkflowNode) => WorkflowNode): WorkflowNode[] {
		return haystack.map(n => {
			if (n.id === id) return fn(n)
			if (n.type === 'loop') {
				const cfg = n.config as LoopNodeConfig
				return { ...n, config: { ...cfg, body: { ...cfg.body, nodes: updateNode(cfg.body.nodes, id, fn) } } }
			}
			return n
		})
	}

	let selectedNode = $derived(selectedId ? findNode(nodes, selectedId) : null)

	function uid() { return crypto.randomUUID() }

	function patchNode(id: string, patch: Partial<WorkflowNode>) {
		nodes = updateNode(nodes, id, n => ({ ...n, ...patch }))
	}

	function patchConfig(id: string, patch: Record<string, unknown>) {
		nodes = updateNode(nodes, id, n => ({ ...n, config: { ...n.config, ...patch } }))
	}

	function addNodeAfter(afterId: string | null, type: WorkflowNode['type'], context?: { branch: 'yes'|'no'|'body'; conditionId?: string; loopId?: string }) {
		const id = uid()
		const label = type === 'prompt' ? 'Prompt' : type === 'condition' ? 'Condition' : 'Loop'
		const config =
			type === 'prompt'    ? { prompt: '' } :
			type === 'condition' ? { question: '' } :
			                       { stepId: '', parseAs: 'json-array' as const, body: { nodes: [], edges: [] } }

		const newNode: WorkflowNode = { id, type, label, position: { x: 0, y: 0 }, config }

		if (context?.branch && context.conditionId) {
			const handle = context.branch === 'yes' ? 'true' : 'false'
			const branchEdges = edges.filter(e => e.source === context.conditionId && e.sourceHandle === handle)
			let lastId = branchEdges[0]?.target
			const visited = new Set<string>()
			while (lastId) {
				if (visited.has(lastId)) break
				visited.add(lastId)
				const next = edges.find(e => e.source === lastId)
				if (!next) break
				lastId = next.target
			}
			nodes = [...nodes, newNode]
			edges = lastId
				? [...edges, { id: uid(), source: lastId, target: id }]
				: [...edges, { id: uid(), source: context.conditionId!, target: id, sourceHandle: handle as 'true'|'false' }]
			selectedId = id
			return
		}

		if (context?.branch === 'body' && context.loopId) {
			nodes = nodes.map(n => {
				if (n.id !== context.loopId || n.type !== 'loop') return n
				const cfg = n.config as LoopNodeConfig
				const bodyNodes = [...cfg.body.nodes, newNode]
				const lastBodyNode = cfg.body.nodes[cfg.body.nodes.length - 1]
				const newEdges = lastBodyNode
					? [...cfg.body.edges, { id: uid(), source: lastBodyNode.id, target: id }]
					: cfg.body.edges
				return { ...n, config: { ...cfg, body: { nodes: bodyNodes, edges: newEdges } } }
			})
			selectedId = id
			return
		}

		nodes = [...nodes, newNode]
		if (afterId) {
			const existingEdge = edges.find(e => e.source === afterId && !e.sourceHandle)
			if (existingEdge) {
				edges = edges.filter(e => e.id !== existingEdge.id)
				edges = [...edges, { id: uid(), source: afterId, target: id }, { id: uid(), source: id, target: existingEdge.target }]
			} else {
				edges = [...edges, { id: uid(), source: afterId, target: id }]
			}
		} else {
			const hasOutgoing = new Set(edges.filter(e => !e.sourceHandle).map(e => e.source))
			const lastMain = nodes.find(n => !hasOutgoing.has(n.id) && n.id !== id)
			if (lastMain) edges = [...edges, { id: uid(), source: lastMain.id, target: id }]
		}
		selectedId = id
	}

	function deleteNode(id: string) {
		const incoming = edges.filter(e => e.target === id)
		const outgoing = edges.filter(e => e.source === id && !e.sourceHandle)
		if (incoming.length === 1 && outgoing.length === 1) {
			const sh = incoming[0].sourceHandle
			const newEdge: WorkflowEdge = { id: uid(), source: incoming[0].source, target: outgoing[0].target, ...(sh ? { sourceHandle: sh } : {}) }
			edges = [...edges.filter(e => e.source !== id && e.target !== id), newEdge]
		} else {
			edges = edges.filter(e => e.source !== id && e.target !== id)
		}
		nodes = nodes.filter(n => n.id !== id)
		if (selectedId === id) selectedId = null
	}

	function moveNode(id: string, dir: -1 | 1) {
		const edge = dir === -1
			? edges.find(e => e.target === id && !e.sourceHandle)
			: edges.find(e => e.source === id && !e.sourceHandle)
		if (!edge) return
		const sibId = dir === -1 ? edge.source : edge.target
		const sib = nodes.find(n => n.id === sibId)
		if (!sib) return
		patchNode(id,    { label: sib.label,              type: sib.type,              config: sib.config })
		patchNode(sibId, { label: selectedNode!.label, type: selectedNode!.type, config: selectedNode!.config })
		selectedId = sibId
	}

	// ── Save / Run ───────────────────────────────────────────────────────────

	let saving    = $state(false)
	let saveError = $state('')

	async function save(): Promise<boolean> {
		saving = true; saveError = ''
		try {
			const updated: Workflow = { ...workflow, name, schedule: schedule.trim() || null, enabled, nodes, edges, updatedAt: new Date().toISOString() }
			const res = await fetch(`/api/workflows/${workflow.id}`, {
				method: 'PUT',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify(updated),
			})
			if (!res.ok) throw new Error(await res.text())
			onsave(await res.json())
			return true
		} catch (err: any) {
			saveError = err.message; return false
		} finally {
			saving = false
		}
	}

	type RunStatus = 'idle'|'running'|'done'|'error'
	let runStatus = $state<RunStatus>('idle')
	let runError  = $state('')
	let runLog    = $state<string[]>([])

	async function run() {
		const ok = await save()
		if (!ok) { runStatus = 'error'; runError = saveError || 'Save failed'; return }
		runStatus = 'running'; runError = ''; runLog = []
		execState = new Map()
		try {
			const res = await fetch(`/api/workflows/${workflow.id}/run`, { method: 'POST' })
			if (!res.ok) throw new Error(await res.text())
			if (!res.body) throw new Error('Empty response')
			const reader = res.body.getReader()
			const decoder = new TextDecoder()
			let buffer = ''
			while (true) {
				const { done, value } = await reader.read()
				if (done) break
				buffer += decoder.decode(value, { stream: true })
				const lines = buffer.split('\n')
				buffer = lines.pop() ?? ''
				for (const line of lines) {
					if (!line.startsWith('data: ')) continue
					handleEvent(JSON.parse(line.slice(6)))
				}
			}
		} catch (err: any) {
			runStatus = 'error'; runError = err.message
		}
	}

	function handleEvent(event: ExecutionEvent | { type: 'error'; error: string }) {
		const m = new Map(execState)
		switch (event.type) {
			case 'node:start':    m.set(event.id, { status: 'running' }); runLog = [...runLog, `> ${event.label}`]; break
			case 'node:complete': m.set(event.id, { status: 'completed', output: event.output }); runLog = [...runLog, `✓ ${event.label}`]; break
			case 'node:skip':     m.set(event.id, { status: 'skipped' }); break
			case 'node:error':    m.set(event.id, { status: 'error', output: event.error }); runLog = [...runLog, `✗ ${event.label}`]; runStatus = 'error'; runError = event.error; break
			case 'done':          runStatus = 'done'; runLog = [...runLog, '-- done --']; break
			case 'error':         runStatus = 'error'; runError = (event as any).error; break
		}
		execState = m
	}
</script>

<div class="card" class:editing>

	<!-- Card header -->
	<div class="card-header">
		{#if editing}
			<input class="name-input" bind:value={name} placeholder="workflow name" />
		{:else}
			<span class="wf-name">{name || 'untitled'}</span>
		{/if}
		<div class="header-actions">
			{#if editing}
				<button class="danger" onclick={cancelEdit}>cancel</button>
			{:else}
				<button onclick={openEdit}>edit</button>
			{/if}
			<button class="accent" onclick={run} disabled={runStatus === 'running'}>
				{runStatus === 'running' ? 'running…' : '▶ run'}
			</button>
			<button class="danger" onclick={ondelete}>del</button>
		</div>
	</div>

	<!-- Edit toolbar (only when editing) -->
	{#if editing}
		<div class="toolbar">
			<button onclick={() => addNodeAfter(selectedId, 'prompt')}>+ prompt</button>
			<button onclick={() => addNodeAfter(selectedId, 'condition')}>+ cond</button>
			<button onclick={() => addNodeAfter(selectedId, 'loop')}>+ loop</button>
			{#if selectedId}
				<button class="danger" onclick={() => deleteNode(selectedId!)}>delete node</button>
			{/if}
			<div class="spacer"></div>
			<button class="accent" onclick={save} disabled={saving}>{saving ? 'saving…' : 'save'}</button>
		</div>
	{/if}

	<!-- Banners -->
	{#if saveError}<div class="banner err">{saveError}</div>{/if}
	{#if runStatus === 'error' && runError}<div class="banner err">error: {runError}</div>{/if}
	{#if runStatus === 'done'}<div class="banner ok">-- run complete --</div>{/if}

	<!-- Flow canvas -->
	<div class="canvas" role="presentation"
		onclick={(e) => { if (editing && e.target === e.currentTarget) selectedId = null }}
		onkeydown={(e) => { if (e.key === 'Escape') selectedId = null }}
	>
		{#if nodes.length === 0}
			<span class="canvas-empty">{editing ? 'add a node above to get started' : 'empty'}</span>
		{:else}
			<div class="flow">
				{@render chain(layout)}
			</div>
		{/if}
	</div>

	<!-- Run log -->
	{#if runLog.length}
		<div class="run-log">
			{#each runLog as line}<span class="log-line">{line}</span>{/each}
		</div>
	{/if}

	<!-- Edit panel (inline, only when editing and a node is selected) -->
	{#if editing && selectedNode}
		{@const n = selectedNode}
		<div class="panel">
			<div class="panel-row">
				<span class="panel-type">[{n.type}]</span>
				<button class="dim" onclick={() => moveNode(n.id, -1)}>◄</button>
				<button class="dim" onclick={() => moveNode(n.id, 1)}>►</button>
				<div class="spacer"></div>
				<button class="dim" onclick={() => (selectedId = null)}>✕</button>
			</div>

			<label>
				<span>label</span>
				<input value={n.label} oninput={(e) => patchNode(n.id, { label: (e.target as HTMLInputElement).value })} />
			</label>

			{#if n.type === 'prompt'}
				<label>
					<span>prompt</span>
					<textarea rows="14"
						value={(n.config as PromptNodeConfig).prompt}
						oninput={(e) => patchConfig(n.id, { prompt: (e.target as HTMLTextAreaElement).value })}
					></textarea>
				</label>
				{#if execState.get(n.id)?.output}
					<div class="output-block">{execState.get(n.id)?.output}</div>
				{/if}

			{:else if n.type === 'condition'}
				<label>
					<span>question</span>
					<textarea rows="8"
						value={(n.config as ConditionNodeConfig).question}
						oninput={(e) => patchConfig(n.id, { question: (e.target as HTMLTextAreaElement).value })}
					></textarea>
				</label>
				<div class="branch-actions">
					<button onclick={() => addNodeAfter(null, 'prompt', { branch: 'yes', conditionId: n.id })}>+ yes</button>
					<button onclick={() => addNodeAfter(null, 'prompt', { branch: 'no',  conditionId: n.id })}>+ no</button>
				</div>

			{:else if n.type === 'loop'}
				<label>
					<span>source step id</span>
					<input value={(n.config as LoopNodeConfig).stepId}
						oninput={(e) => patchConfig(n.id, { stepId: (e.target as HTMLInputElement).value })} />
				</label>
				<label>
					<span>parse as</span>
					<select value={(n.config as LoopNodeConfig).parseAs}
						onchange={(e) => patchConfig(n.id, { parseAs: (e.target as HTMLSelectElement).value })}>
						<option value="json-array">json array</option>
						<option value="lines">lines</option>
					</select>
				</label>
				<button onclick={() => addNodeAfter(null, 'prompt', { branch: 'body', loopId: n.id })}>+ body node</button>
			{/if}

			<div class="node-id">id: {n.id}</div>
		</div>
	{/if}

	<!-- Status bar (only when editing) -->
	{#if editing}
		<div class="status-bar">
			<span class="dim">cron</span>
			<input class="cron-input" bind:value={schedule} placeholder="0 9 * * *" />
			<label class="enabled-label">
				<input type="checkbox" bind:checked={enabled} />
				<span>enabled</span>
			</label>
			<div class="spacer"></div>
			<span class="dim">{nodes.length} node{nodes.length !== 1 ? 's' : ''}</span>
		</div>
	{/if}
</div>

<!-- ── Recursive snippets ────────────────────────────────────────────────── -->

{#snippet chain(items: LayoutItem[])}
	<div class="chain">
		{#each items as item, i}
			{#if i > 0}<span class="arrow">──►</span>{/if}
			{#if item.kind === 'node'}
				{@render flowNode(item.node)}
			{:else if item.kind === 'branch'}
				{@render branchBlock(item)}
			{:else if item.kind === 'loop'}
				{@render loopBlock(item)}
			{/if}
		{/each}
		{#if items.length === 0}
			<span class="empty-chain">( empty )</span>
		{/if}
	</div>
{/snippet}

{#snippet flowNode(node: WorkflowNode)}
	{@const es = execState.get(node.id)}
	<div
		class="node"
		role="presentation"
		class:selected={selectedId === node.id}
		class:running={es?.status === 'running'}
		class:completed={es?.status === 'completed'}
		class:skipped={es?.status === 'skipped'}
		class:errored={es?.status === 'error'}
		class:clickable={editing}
		onclick={(e) => { if (editing) { e.stopPropagation(); selectedId = node.id } }}
	>
		<div class="node-type">{node.type === 'prompt' ? 'PROMPT' : node.type === 'condition' ? 'COND?' : 'LOOP↻'}</div>
		<div class="node-label">{node.label}</div>
		{#if es?.output}
			<div class="node-output">{es.output.slice(0, 60)}{es.output.length > 60 ? '…' : ''}</div>
		{/if}
	</div>
{/snippet}

{#snippet branchBlock(item: Extract<LayoutItem, { kind: 'branch' }>)}
	<div class="branch-block">
		{@render flowNode(item.condition)}
		<div class="branch-arms">
			<div class="arm">
				<span class="arm-label yes-label">YES</span>
				{#if item.yes.length}<span class="arrow">──►</span>{/if}
				{@render chain(item.yes)}
			</div>
			<div class="arm">
				<span class="arm-label no-label">NO </span>
				{#if item.no.length}<span class="arrow">──►</span>{/if}
				{@render chain(item.no)}
			</div>
		</div>
	</div>
{/snippet}

{#snippet loopBlock(item: Extract<LayoutItem, { kind: 'loop' }>)}
	<div class="loop-block">
		{@render flowNode(item.node)}
		<div class="loop-body">
			<span class="loop-label">↻ body</span>
			{@render chain(item.body)}
		</div>
	</div>
{/snippet}

<style>
	/* ── Card ── */
	.card {
		background: #0a0a0a;
		border-bottom: 1px solid #1a4a1a;
		font-family: monospace;
		color: #33ff33;
		font-size: 1.3rem;
	}

	/* ── Card header ── */
	.card-header {
		display: flex;
		align-items: center;
		gap: 0.5rem;
		padding: 0.5rem 0.75rem;
		border-bottom: 1px solid #0f2f0f;
	}

	.wf-name {
		flex: 1;
		font-size: 1.3rem;
		overflow: hidden;
		text-overflow: ellipsis;
		white-space: nowrap;
	}

	.name-input {
		flex: 1;
		background: transparent;
		border: none;
		border-bottom: 1px solid #1a4a1a;
		color: #33ff33;
		font-family: monospace;
		font-size: 1.3rem;
		padding: 0.1rem 0.2rem;
		min-width: 0;
	}
	.name-input:focus { outline: none; border-bottom-color: #33ff33; }

	.header-actions { display: flex; gap: 0.35rem; flex-shrink: 0; }

	/* ── Toolbar ── */
	.toolbar {
		display: flex;
		align-items: center;
		gap: 0.35rem;
		padding: 0.35rem 0.75rem;
		border-bottom: 1px solid #0f2f0f;
	}
	.spacer { flex: 1; }

	/* ── Buttons ── */
	button {
		background: transparent;
		border: 1px solid #1a4a1a;
		color: #33ff33;
		font-family: monospace;
		font-size: 1.2rem;
		padding: 0.2rem 0.45rem;
		cursor: pointer;
		white-space: nowrap;
	}
	button:hover:not(:disabled) { border-color: #33ff33; }
	button:disabled { opacity: 0.35; cursor: default; }
	button.accent  { border-color: #33ff33; }
	button.danger  { border-color: #3a1a1a; color: #ff6666; }
	button.danger:hover:not(:disabled) { border-color: #ff3333; }
	button.dim     { color: #1a6a1a; border-color: transparent; }
	button.dim:hover:not(:disabled) { color: #33ff33; border-color: #1a4a1a; }

	/* ── Banners ── */
	.banner { padding: 0.25rem 0.75rem; font-size: 1.15rem; }
	.banner.err { color: #ff3333; }
	.banner.ok  { color: #33ff33; }

	/* ── Canvas ── */
	.canvas {
		padding: 1rem 1.25rem;
		overflow-x: auto;
		overflow-y: visible;
	}

	.canvas-empty {
		color: #1a4a1a;
		font-size: 1.15rem;
	}

	/* ── Flow & chain ── */
	.flow   { display: flex; align-items: center; }
	.chain  { display: flex; align-items: center; }
	.arrow  { color: #1a6a1a; padding: 0 0.35rem; user-select: none; flex-shrink: 0; }
	.empty-chain { color: #1a4a1a; font-size: 1.1rem; padding: 0 0.4rem; }

	/* ── Nodes ── */
	.node {
		border: 1px solid #1a6a1a;
		padding: 0.4rem 0.65rem;
		min-width: 90px;
		max-width: 160px;
		display: flex;
		flex-direction: column;
		gap: 0.15rem;
		flex-shrink: 0;
	}
	.node.clickable { cursor: pointer; }
	.node.clickable:hover { border-color: #33ff33; }
	.node.selected  { border-color: #ffb000; color: #ffb000; }
	.node.running   { border-color: #00ffff; color: #00ffff; animation: blink 0.8s step-end infinite; }
	.node.completed { border-color: #33ff33; }
	.node.skipped   { border-color: #1a4a1a; color: #1a4a1a; }
	.node.errored   { border-color: #ff3333; color: #ff3333; }

	.node-type   { font-size: 0.85rem; opacity: 0.55; letter-spacing: 0.05em; }
	.node-label  { font-size: 1.15rem; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
	.node-output { font-size: 0.95rem; opacity: 0.65; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }

	@keyframes blink { 50% { opacity: 0.35; } }

	/* ── Branch ── */
	.branch-block { display: flex; align-items: center; flex-shrink: 0; }
	.branch-arms  {
		display: flex; flex-direction: column; gap: 0.5rem;
		border-left: 1px solid #1a6a1a;
		padding-left: 0.5rem;
		margin-left: 0.5rem;
	}
	.arm        { display: flex; align-items: center; }
	.arm-label  { font-size: 1.05rem; width: 3.2rem; flex-shrink: 0; }
	.yes-label  { color: #33ff33; }
	.no-label   { color: #ff6666; }

	/* ── Loop ── */
	.loop-block {
		display: flex; flex-direction: column; gap: 0.35rem;
		border: 1px solid #1a4a1a;
		padding: 0.4rem 0.5rem;
		flex-shrink: 0;
	}
	.loop-body  { display: flex; align-items: center; gap: 0.5rem; border-top: 1px dashed #1a4a1a; padding-top: 0.35rem; }
	.loop-label { color: #1a8a1a; font-size: 1.05rem; white-space: nowrap; flex-shrink: 0; }

	/* ── Run log ── */
	.run-log {
		display: flex;
		flex-direction: column;
		gap: 0.1rem;
		padding: 0.4rem 0.75rem;
		border-top: 1px solid #0f2f0f;
	}
	.log-line { font-size: 1.1rem; color: #1a8a1a; }

	/* ── Edit panel ── */
	.panel {
		border-top: 1px solid #1a4a1a;
		padding: 0.65rem 0.75rem;
		display: flex;
		flex-direction: column;
		gap: 0.55rem;
	}
	.panel-row  { display: flex; align-items: center; gap: 0.3rem; }
	.panel-type { color: #1a8a1a; font-size: 1.15rem; }

	label          { display: flex; flex-direction: column; gap: 0.2rem; }
	label > span   { font-size: 1.05rem; color: #1a8a1a; }

	input, textarea, select {
		background: #0d0d0d;
		border: 1px solid #1a4a1a;
		color: #33ff33;
		font-family: monospace;
		font-size: 1.2rem;
		padding: 0.3rem 0.4rem;
		width: 100%;
		box-sizing: border-box;
		resize: vertical;
	}
	input:focus, textarea:focus, select:focus { outline: none; border-color: #33ff33; }

	.output-block {
		border-left: 2px solid #33ff33;
		padding: 0.35rem 0.5rem;
		font-size: 1.1rem;
		color: #1a8a1a;
		white-space: pre-wrap;
		word-break: break-word;
		max-height: 120px;
		overflow-y: auto;
	}

	.branch-actions { display: flex; gap: 0.4rem; }
	.node-id        { font-size: 1rem; color: #1a4a1a; padding-top: 0.35rem; border-top: 1px solid #1a4a1a; }

	/* ── Status bar ── */
	.status-bar {
		display: flex;
		align-items: center;
		gap: 0.5rem;
		padding: 0.3rem 0.75rem;
		border-top: 1px solid #0f2f0f;
		font-size: 1.15rem;
	}
	.dim        { color: #1a6a1a; }
	.cron-input { width: 120px; flex-shrink: 0; font-size: 1.1rem; padding: 0.15rem 0.3rem; }

	.enabled-label {
		display: flex; flex-direction: row; align-items: center;
		gap: 0.3rem; cursor: pointer;
	}
	.enabled-label input { width: auto; }
	.enabled-label span  { color: #1a6a1a; font-size: 1.1rem; }
</style>

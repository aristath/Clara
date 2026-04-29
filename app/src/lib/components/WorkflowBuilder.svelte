<script lang="ts">
	import { untrack } from 'svelte'
	import { buildLayout, type LayoutItem } from '$lib/workflow-layout'
	import type { Workflow, FlowStep, PromptStepConfig, ConditionStepConfig, LoopStepConfig, MagiStepConfig } from '$lib/types/workflow'
	import type { ExecutionEvent } from '$lib/server/executor'
	import { magiStore } from '$lib/store/magi'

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
	let steps    = $state<FlowStep[]>(untrack(() => $state.snapshot(workflow.steps) as FlowStep[]))
	let loadedId = $state(untrack(() => workflow.id))

	$effect(() => {
		if (workflow.id === loadedId) return
		loadedId = workflow.id
		name     = workflow.name
		schedule = workflow.schedule ?? ''
		enabled  = workflow.enabled
		steps    = $state.snapshot(workflow.steps) as FlowStep[]
	})

	let layout = $derived(buildLayout(steps))

	// ── UI mode ──────────────────────────────────────────────────────────────

	let editing    = $state(false)
	let selectedId = $state<string | null>(null)

	function openEdit() {
		editing = true
	}

	function cancelEdit() {
		name       = workflow.name
		schedule   = workflow.schedule ?? ''
		enabled    = workflow.enabled
		steps      = $state.snapshot(workflow.steps) as FlowStep[]
		editing    = false
		selectedId = null
	}

	// ── Execution state ──────────────────────────────────────────────────────

	let execState = $state(new Map<string, { status: 'running'|'completed'|'skipped'|'error'; output?: string }>())

	// ── Recursive step helpers ───────────────────────────────────────────────

	function findStep(haystack: FlowStep[], id: string): FlowStep | null {
		for (const s of haystack) {
			if (s.id === id) return s
			if (s.type === 'condition') {
				const found = findStep(s.yes, id) ?? findStep(s.no, id)
				if (found) return found
			}
			if (s.type === 'loop') {
				const found = findStep(s.body, id)
				if (found) return found
			}
		}
		return null
	}

	function updateStep(haystack: FlowStep[], id: string, fn: (s: FlowStep) => FlowStep): FlowStep[] {
		return haystack.map(s => {
			if (s.id === id) return fn(s)
			if (s.type === 'condition') return { ...s, yes: updateStep(s.yes, id, fn), no: updateStep(s.no, id, fn) }
			if (s.type === 'loop')      return { ...s, body: updateStep(s.body, id, fn) }
			return s
		})
	}

	function insertInto(haystack: FlowStep[], afterId: string | null, newStep: FlowStep): FlowStep[] {
		if (afterId === null) return [...haystack, newStep]
		const idx = haystack.findIndex(s => s.id === afterId)
		if (idx !== -1) {
			const copy = [...haystack]
			copy.splice(idx + 1, 0, newStep)
			return copy
		}
		return haystack.map(s => {
			if (s.type === 'condition') return { ...s, yes: insertInto(s.yes, afterId, newStep), no: insertInto(s.no, afterId, newStep) }
			if (s.type === 'loop')      return { ...s, body: insertInto(s.body, afterId, newStep) }
			return s
		})
	}

	function removeFrom(haystack: FlowStep[], id: string): FlowStep[] {
		return haystack
			.filter(s => s.id !== id)
			.map(s => {
				if (s.type === 'condition') return { ...s, yes: removeFrom(s.yes, id), no: removeFrom(s.no, id) }
				if (s.type === 'loop')      return { ...s, body: removeFrom(s.body, id) }
				return s
			})
	}

	function moveStep(haystack: FlowStep[], id: string, dir: -1 | 1): FlowStep[] {
		const idx = haystack.findIndex(s => s.id === id)
		if (idx !== -1) {
			const target = idx + dir
			if (target < 0 || target >= haystack.length) return haystack
			const copy = [...haystack]
			;[copy[idx], copy[target]] = [copy[target], copy[idx]]
			return copy
		}
		return haystack.map(s => {
			if (s.type === 'condition') return { ...s, yes: moveStep(s.yes, id, dir), no: moveStep(s.no, id, dir) }
			if (s.type === 'loop')      return { ...s, body: moveStep(s.body, id, dir) }
			return s
		})
	}

	function appendToCondition(haystack: FlowStep[], condId: string, branch: 'yes' | 'no', newStep: FlowStep): FlowStep[] {
		return haystack.map(s => {
			if (s.id === condId && s.type === 'condition') {
				return branch === 'yes' ? { ...s, yes: [...s.yes, newStep] } : { ...s, no: [...s.no, newStep] }
			}
			if (s.type === 'condition') return { ...s, yes: appendToCondition(s.yes, condId, branch, newStep), no: appendToCondition(s.no, condId, branch, newStep) }
			if (s.type === 'loop')      return { ...s, body: appendToCondition(s.body, condId, branch, newStep) }
			return s
		})
	}

	function appendToLoop(haystack: FlowStep[], loopId: string, newStep: FlowStep): FlowStep[] {
		return haystack.map(s => {
			if (s.id === loopId && s.type === 'loop') return { ...s, body: [...s.body, newStep] }
			if (s.type === 'condition') return { ...s, yes: appendToLoop(s.yes, loopId, newStep), no: appendToLoop(s.no, loopId, newStep) }
			if (s.type === 'loop')      return { ...s, body: appendToLoop(s.body, loopId, newStep) }
			return s
		})
	}

	let selectedStep = $derived(selectedId ? findStep(steps, selectedId) : null)

	function collectIds(haystack: FlowStep[]): { id: string; label: string; type: string }[] {
		const out: { id: string; label: string; type: string }[] = []
		for (const s of haystack) {
			out.push({ id: s.id, label: s.label, type: s.type })
			if (s.type === 'condition') { out.push(...collectIds(s.yes), ...collectIds(s.no)) }
			if (s.type === 'loop')      { out.push(...collectIds(s.body)) }
		}
		return out
	}

	let allStepIds = $derived(collectIds(steps))
	let refOpen = $state(false)

	function uid() { return crypto.randomUUID() }

	function escapeRegex(s: string) { return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') }

	function renameStepId(haystack: FlowStep[], oldId: string, newId: string): FlowStep[] {
		const replaceRef = (text: string) =>
			text.replace(new RegExp(`\\{\\{${escapeRegex(oldId)}\\.output\\}\\}`, 'g'), `{{${newId}.output}}`)
		return haystack.map((s): FlowStep => {
			const id = s.id === oldId ? newId : s.id
			if (s.type === 'prompt')    return { ...s, id, config: { prompt: replaceRef(s.config.prompt) } }
			if (s.type === 'magi')      return { ...s, id, config: { prompt: replaceRef(s.config.prompt) } }
			if (s.type === 'condition') return { ...s, id, config: { question: replaceRef(s.config.question) }, yes: renameStepId(s.yes, oldId, newId), no: renameStepId(s.no, oldId, newId) }
			return { ...s, id, config: { stepId: s.config.stepId === oldId ? newId : s.config.stepId, parseAs: s.config.parseAs }, body: renameStepId(s.body, oldId, newId) }
		})
	}

	function patchStep(id: string, patch: Partial<FlowStep>) {
		steps = updateStep(steps, id, s => ({ ...s, ...patch } as FlowStep))
	}

	function patchConfig(id: string, patch: Record<string, unknown>) {
		steps = updateStep(steps, id, s => ({ ...s, config: { ...(s as any).config, ...patch } } as FlowStep))
	}

	function addNodeAfter(afterId: string | null, type: FlowStep['type'], context?: { branch: 'yes'|'no'|'body'; conditionId?: string; loopId?: string }) {
		const id = uid()
		const label = type === 'prompt' ? 'Prompt' : type === 'condition' ? 'Condition' : type === 'loop' ? 'Loop' : 'MAGI'
		const newStep: FlowStep =
			type === 'prompt'    ? { type, id, label, config: { prompt: '' } } :
			type === 'condition' ? { type, id, label, config: { question: '' }, yes: [], no: [] } :
			type === 'loop'      ? { type, id, label, config: { stepId: '', parseAs: 'json-array' }, body: [] } :
			                       { type, id, label, config: { prompt: '' } }

		if (context?.branch === 'yes' && context.conditionId) {
			steps = appendToCondition(steps, context.conditionId, 'yes', newStep)
		} else if (context?.branch === 'no' && context.conditionId) {
			steps = appendToCondition(steps, context.conditionId, 'no', newStep)
		} else if (context?.branch === 'body' && context.loopId) {
			steps = appendToLoop(steps, context.loopId, newStep)
		} else {
			steps = insertInto(steps, afterId, newStep)
		}
		selectedId = id
	}

	function deleteNode(id: string) {
		steps = removeFrom(steps, id)
		if (selectedId === id) selectedId = null
	}

	function moveNode(id: string, dir: -1 | 1) {
		steps = moveStep(steps, id, dir)
	}

	// ── Save / Run ───────────────────────────────────────────────────────────

	let saving    = $state(false)
	let saveError = $state('')

	async function save(): Promise<boolean> {
		saving = true; saveError = ''
		try {
			const updated: Workflow = { ...workflow, name, schedule: schedule.trim() || null, enabled, steps, updatedAt: new Date().toISOString() }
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
			case 'magi:output':   magiStore.set({ stepId: event.id, label: event.label, output: event.output, timestamp: new Date().toISOString() }); break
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
			<button onclick={() => addNodeAfter(selectedId, 'magi')}>+ magi</button>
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
		{#if steps.length === 0}
			<span class="canvas-empty">{editing ? 'add a step above to get started' : 'empty'}</span>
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

	<!-- Edit panel (inline, only when editing and a step is selected) -->
	{#if editing && selectedStep}
		{@const s = selectedStep}
		<div class="panel">
			<div class="panel-row">
				<span class="panel-type">[{s.type}]</span>
				<button class="dim" onclick={() => moveNode(s.id, -1)}>◄</button>
				<button class="dim" onclick={() => moveNode(s.id, 1)}>►</button>
				<div class="spacer"></div>
				<button class="dim" onclick={() => (selectedId = null)}>✕</button>
			</div>

			<label>
				<span>label</span>
				<input value={s.label} oninput={(e) => patchStep(s.id, { label: (e.target as HTMLInputElement).value })} />
			</label>

			{#if s.type === 'prompt'}
				<label>
					<span>prompt</span>
					<textarea rows="14"
						value={(s.config as PromptStepConfig).prompt}
						oninput={(e) => patchConfig(s.id, { prompt: (e.target as HTMLTextAreaElement).value })}
					></textarea>
				</label>
				{#if execState.get(s.id)?.output}
					<div class="output-block">{execState.get(s.id)?.output}</div>
				{/if}
				{@render templateRef()}

			{:else if s.type === 'condition'}
				<label>
					<span>question</span>
					<textarea rows="8"
						value={(s.config as ConditionStepConfig).question}
						oninput={(e) => patchConfig(s.id, { question: (e.target as HTMLTextAreaElement).value })}
					></textarea>
				</label>
				{@render templateRef()}
				<div class="branch-actions">
					<button onclick={() => addNodeAfter(null, 'prompt', { branch: 'yes', conditionId: s.id })}>+ yes</button>
					<button onclick={() => addNodeAfter(null, 'prompt', { branch: 'no',  conditionId: s.id })}>+ no</button>
				</div>

			{:else if s.type === 'loop'}
				<label>
					<span>source step id</span>
					<input value={(s.config as LoopStepConfig).stepId}
						oninput={(e) => patchConfig(s.id, { stepId: (e.target as HTMLInputElement).value })} />
				</label>
				<label>
					<span>parse as</span>
					<select value={(s.config as LoopStepConfig).parseAs}
						onchange={(e) => patchConfig(s.id, { parseAs: (e.target as HTMLSelectElement).value })}>
						<option value="json-array">json array</option>
						<option value="lines">lines</option>
					</select>
				</label>
				<button onclick={() => addNodeAfter(null, 'prompt', { branch: 'body', loopId: s.id })}>+ body step</button>

			{:else if s.type === 'magi'}
				<label>
					<span>prompt</span>
					<textarea rows="14"
						value={(s.config as MagiStepConfig).prompt}
						oninput={(e) => patchConfig(s.id, { prompt: (e.target as HTMLTextAreaElement).value })}
					></textarea>
				</label>
				{#if execState.get(s.id)?.output}
					<div class="output-block">{execState.get(s.id)?.output}</div>
				{/if}
				{@render templateRef()}
			{/if}

			<label class="id-label">
				<span>id</span>
				<input
					value={s.id}
					onblur={(e) => {
						const newId = (e.target as HTMLInputElement).value.trim()
						if (!newId || newId === s.id) { (e.target as HTMLInputElement).value = s.id; return }
						steps = renameStepId(steps, s.id, newId)
						selectedId = newId
					}}
					onkeydown={(e) => {
						if (e.key === 'Enter') (e.target as HTMLInputElement).blur()
						if (e.key === 'Escape') { (e.target as HTMLInputElement).value = s.id; (e.target as HTMLInputElement).blur() }
					}}
				/>
			</label>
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
			<span class="dim">{steps.length} step{steps.length !== 1 ? 's' : ''}</span>
		</div>
	{/if}
</div>

<!-- ── Recursive snippets ────────────────────────────────────────────────── -->

{#snippet chain(items: LayoutItem[])}
	<div class="chain">
		{#each items as item, i}
			{#if i > 0}<span class="arrow">❯</span>{/if}
			{#if item.kind === 'node'}
				{@render flowNode(item.step)}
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

{#snippet flowNode(step: FlowStep)}
	{@const es = execState.get(step.id)}
	<div
		class="node"
		role="presentation"
		class:selected={selectedId === step.id}
		class:running={es?.status === 'running'}
		class:completed={es?.status === 'completed'}
		class:skipped={es?.status === 'skipped'}
		class:errored={es?.status === 'error'}
		class:clickable={editing}
		onclick={(e) => { if (editing) { e.stopPropagation(); selectedId = step.id } }}
	>
		<div class="node-step-id">{step.type === 'prompt' ? '»' : step.type === 'condition' ? '⁇' : step.type === 'magi' ? '▲' : '↺'} {step.id}</div>
	</div>
{/snippet}

{#snippet branchBlock(item: Extract<LayoutItem, { kind: 'branch' }>)}
	<div class="branch-block">
		{@render flowNode(item.step)}
		<div class="branch-arms">
			<div class="arm">
				<span class="arm-label yes-label">YES</span>
				{#if item.yes.length}<span class="arrow">❯</span>{/if}
				{@render chain(item.yes)}
			</div>
			<div class="arm">
				<span class="arm-label no-label">NO </span>
				{#if item.no.length}<span class="arrow">❯</span>{/if}
				{@render chain(item.no)}
			</div>
		</div>
	</div>
{/snippet}

{#snippet templateRef()}
	<div class="ref-block">
		<button class="ref-toggle dim" onclick={() => (refOpen = !refOpen)}>
			{refOpen ? '▾' : '▸'} template vars
		</button>
		{#if refOpen}
			<div class="ref-body">
				<div class="ref-section">
					<div class="ref-row"><code>{'{{step-id.output}}'}</code><span>output of any step</span></div>
					<div class="ref-row"><code>{'{{item}}'}</code><span>current loop item</span></div>
					<div class="ref-row"><code>{'{{item.field}}'}</code><span>JSON field from loop item</span></div>
				</div>
				{#if allStepIds.length > 1}
					<div class="ref-divider"></div>
					<div class="ref-section">
						{#each allStepIds as step}
							{#if step.id !== selectedId}
								<div class="ref-row">
									<code>{step.id}</code>
									<span class="ref-label">{step.label}</span>
								</div>
							{/if}
						{/each}
					</div>
				{/if}
			</div>
		{/if}
	</div>
{/snippet}

{#snippet loopBlock(item: Extract<LayoutItem, { kind: 'loop' }>)}
	<div class="loop-block">
		{@render flowNode(item.step)}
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
		font-size: 1rem;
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
		font-size: 1rem;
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
		font-size: 1rem;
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
		font-size: 1rem;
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
	.banner { padding: 0.25rem 0.75rem; font-size: 0.85rem; }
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
		font-size: 0.85rem;
	}

	/* ── Flow & chain ── */
	.flow   { display: flex; align-items: center; }
	.chain  { display: flex; align-items: center; }
	.arrow  { color: #1a6a1a; padding: 0 0.35rem; user-select: none; flex-shrink: 0; }
	.empty-chain { color: #1a4a1a; font-size: 0.85rem; padding: 0 0.4rem; }

	/* ── Nodes ── */
	.node {
		border: 1px solid #1a6a1a;
		padding: 0.4rem 0.65rem;
		min-width: 90px;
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

	.node-step-id { font-size: 1rem; }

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
	.arm-label  { font-size: 0.85rem; width: 3.2rem; flex-shrink: 0; }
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
	.loop-label { color: #1a8a1a; font-size: 0.85rem; white-space: nowrap; flex-shrink: 0; }

	/* ── Run log ── */
	.run-log {
		display: flex;
		flex-direction: column;
		gap: 0.1rem;
		padding: 0.4rem 0.75rem;
		border-top: 1px solid #0f2f0f;
	}
	.log-line { font-size: 0.85rem; color: #1a8a1a; }

	/* ── Edit panel ── */
	.panel {
		border-top: 1px solid #4a3000;
		padding: 0.65rem 0.75rem;
		display: flex;
		flex-direction: column;
		gap: 0.55rem;
	}
	.panel-row  { display: flex; align-items: center; gap: 0.3rem; }
	.panel-type { color: #8a5000; font-size: 0.85rem; }

	label          { display: flex; flex-direction: column; gap: 0.2rem; }
	label > span   { font-size: 0.85rem; color: #1a8a1a; }

	input, textarea, select {
		background: #0d0d0d;
		border: 1px solid #1a4a1a;
		color: #33ff33;
		font-family: monospace;
		font-size: 1rem;
		padding: 0.3rem 0.4rem;
		width: 100%;
		box-sizing: border-box;
		resize: vertical;
	}
	input:focus, textarea:focus, select:focus { outline: none; border-color: #33ff33; }

	/* ── Panel inputs — amber ── */
	.panel label > span   { color: #8a5000; }
	.panel input,
	.panel textarea,
	.panel select         { border-color: #4a3000; color: #ffb000; }
	.panel input:focus,
	.panel textarea:focus,
	.panel select:focus   { border-color: #ffb000; }

	.output-block {
		border-left: 2px solid #ffb000;
		padding: 0.35rem 0.5rem;
		font-size: 0.85rem;
		color: #8a5000;
		white-space: pre-wrap;
		word-break: break-word;
		max-height: 120px;
		overflow-y: auto;
	}

	.branch-actions { display: flex; gap: 0.4rem; }
	.id-label       { border-top: 1px solid #4a3000; padding-top: 0.35rem; }

	/* ── Template reference ── */
	.ref-block { border-top: 1px solid #2a1a00; padding-top: 0.4rem; }
	.ref-toggle { border: none; padding: 0.1rem 0; font-size: 0.85rem; }
	.ref-body {
		margin-top: 0.35rem;
		border: 1px solid #4a3000;
		padding: 0.4rem 0.55rem;
		display: flex;
		flex-direction: column;
		gap: 0.2rem;
	}
	.ref-section { display: flex; flex-direction: column; gap: 0.15rem; }
	.ref-divider { border-top: 1px solid #4a3000; margin: 0.25rem 0; }
	.ref-row { display: flex; align-items: baseline; gap: 0.6rem; font-size: 0.85rem; }
	.ref-row code { color: #ffb000; white-space: nowrap; flex-shrink: 0; }
	.ref-row span { color: #8a5000; }
	.ref-label { font-style: italic; }

	/* ── Panel buttons — amber override ── */
	.panel button               { color: #ffb000; border-color: #4a3000; }
	.panel button:hover:not(:disabled) { border-color: #ffb000; }
	.panel button.dim           { color: #6a4000; border-color: transparent; }
	.panel button.dim:hover:not(:disabled) { color: #ffb000; border-color: #4a3000; }

	/* ── Status bar ── */
	.status-bar {
		display: flex;
		align-items: center;
		gap: 0.5rem;
		padding: 0.3rem 0.75rem;
		border-top: 1px solid #0f2f0f;
		font-size: 0.85rem;
	}
	.dim        { color: #1a6a1a; }
	.cron-input { width: 120px; flex-shrink: 0; font-size: 0.85rem; padding: 0.15rem 0.3rem; }

	.enabled-label {
		display: flex; flex-direction: row; align-items: center;
		gap: 0.3rem; cursor: pointer;
	}
	.enabled-label input { width: auto; }
	.enabled-label span  { color: #1a6a1a; font-size: 0.85rem; }
</style>

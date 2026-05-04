<script lang="ts">
	import { untrack } from 'svelte'
	import { buildRows, type WorkflowRow } from '$lib/workflow-layout'
	import { clientId } from '$lib/client-id'
	import { renameStepId } from '$lib/workflow-rename'
	import { normalizeRunMode, type RunMode } from '$lib/run-mode'
	import type { Workflow, FlowStep, PromptStepConfig, ConditionStepConfig, LoopStepConfig, UntilStepConfig, MagiStepConfig, ShellStepConfig } from '$lib/types/workflow'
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

	let rows = $derived(buildRows(steps))

	function stepGlyph(type: string): string {
		return type === 'prompt'    ? '»'
		     : type === 'condition' ? '⁇'
		     : type === 'magi'      ? '▲'
		     : type === 'shell'     ? '$'
		     : type === 'until'     ? '↺'
		     : '↻'  // loop
	}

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
			if (s.type === 'loop' || s.type === 'until') {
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
			if (s.type === 'loop' || s.type === 'until') return { ...s, body: updateStep(s.body, id, fn) }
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
			if (s.type === 'loop' || s.type === 'until') return { ...s, body: insertInto(s.body, afterId, newStep) }
			return s
		})
	}

	function removeFrom(haystack: FlowStep[], id: string): FlowStep[] {
		return haystack
			.filter(s => s.id !== id)
			.map(s => {
				if (s.type === 'condition') return { ...s, yes: removeFrom(s.yes, id), no: removeFrom(s.no, id) }
				if (s.type === 'loop' || s.type === 'until') return { ...s, body: removeFrom(s.body, id) }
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
			if (s.type === 'loop' || s.type === 'until') return { ...s, body: moveStep(s.body, id, dir) }
			return s
		})
	}

	function appendToCondition(haystack: FlowStep[], condId: string, branch: 'yes' | 'no', newStep: FlowStep): FlowStep[] {
		return haystack.map(s => {
			if (s.id === condId && s.type === 'condition') {
				return branch === 'yes' ? { ...s, yes: [...s.yes, newStep] } : { ...s, no: [...s.no, newStep] }
			}
			if (s.type === 'condition') return { ...s, yes: appendToCondition(s.yes, condId, branch, newStep), no: appendToCondition(s.no, condId, branch, newStep) }
			if (s.type === 'loop' || s.type === 'until') return { ...s, body: appendToCondition(s.body, condId, branch, newStep) }
			return s
		})
	}

	function appendToLoop(haystack: FlowStep[], loopId: string, newStep: FlowStep): FlowStep[] {
		return haystack.map(s => {
			if (s.id === loopId && (s.type === 'loop' || s.type === 'until')) return { ...s, body: [...s.body, newStep] }
			if (s.type === 'condition') return { ...s, yes: appendToLoop(s.yes, loopId, newStep), no: appendToLoop(s.no, loopId, newStep) }
			if (s.type === 'loop' || s.type === 'until') return { ...s, body: appendToLoop(s.body, loopId, newStep) }
			return s
		})
	}

	let selectedStep = $derived(selectedId ? findStep(steps, selectedId) : null)

	function collectIds(haystack: FlowStep[]): { id: string; label: string; type: string }[] {
		const out: { id: string; label: string; type: string }[] = []
		for (const s of haystack) {
			out.push({ id: s.id, label: s.label, type: s.type })
			if (s.type === 'condition') { out.push(...collectIds(s.yes), ...collectIds(s.no)) }
			if (s.type === 'loop' || s.type === 'until') { out.push(...collectIds(s.body)) }
		}
		return out
	}

	let allStepIds = $derived(collectIds(steps))
	let refOpen = $state(false)

	function uid() { return clientId("step") }

	function patchStep(id: string, patch: Partial<FlowStep>) {
		steps = updateStep(steps, id, s => ({ ...s, ...patch } as FlowStep))
	}

	function patchConfig(id: string, patch: Record<string, unknown>) {
		steps = updateStep(steps, id, s => ({ ...s, config: { ...(s as any).config, ...patch } } as FlowStep))
	}

	function addNodeAfter(afterId: string | null, type: FlowStep['type'], context?: { branch: 'yes'|'no'|'body'; conditionId?: string; loopId?: string }) {
		const id = uid()
		const label = type === 'prompt' ? 'Prompt' : type === 'condition' ? 'Condition' : type === 'loop' ? 'Loop' : type === 'until' ? 'Until' : type === 'shell' ? 'Shell' : 'MAGI'
		const newStep: FlowStep =
			type === 'prompt'    ? { type, id, label, config: { prompt: '' } } :
			type === 'condition' ? { type, id, label, config: { question: '' }, yes: [], no: [] } :
			type === 'loop'      ? { type, id, label, config: { stepId: '', parseAs: 'json-array' }, body: [] } :
			type === 'until'     ? { type, id, label, config: { condition: '', maxIterations: 10 }, body: [] } :
			type === 'shell'     ? { type, id, label, config: { command: '' } } :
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

	// ── Cron editor ─────────────────────────────────────────────────────────

	function ordinal(n: number): string {
		const s = ['th', 'st', 'nd', 'rd']
		const v = n % 100
		return n + (s[(v - 20) % 10] || s[v] || s[0])
	}

	const MINUTE_OPTS = [
		{ v: '*',  d: 'every minute' },
		{ v: '0',  d: ':00 — on the hour' },
		{ v: '5',  d: ':05' },
		{ v: '10', d: ':10' },
		{ v: '15', d: ':15 — quarter past' },
		{ v: '20', d: ':20' },
		{ v: '30', d: ':30 — half past' },
		{ v: '45', d: ':45 — quarter to' },
	]

	const HOUR_OPTS = [
		{ v: '*',  d: 'every hour' },
		{ v: '0',  d: 'midnight' },
		{ v: '1',  d: '1 AM' },
		{ v: '2',  d: '2 AM' },
		{ v: '3',  d: '3 AM' },
		{ v: '4',  d: '4 AM' },
		{ v: '5',  d: '5 AM' },
		{ v: '6',  d: '6 AM' },
		{ v: '7',  d: '7 AM' },
		{ v: '8',  d: '8 AM' },
		{ v: '9',  d: '9 AM' },
		{ v: '10', d: '10 AM' },
		{ v: '11', d: '11 AM' },
		{ v: '12', d: 'noon' },
		{ v: '13', d: '1 PM' },
		{ v: '14', d: '2 PM' },
		{ v: '15', d: '3 PM' },
		{ v: '16', d: '4 PM' },
		{ v: '17', d: '5 PM' },
		{ v: '18', d: '6 PM' },
		{ v: '19', d: '7 PM' },
		{ v: '20', d: '8 PM' },
		{ v: '21', d: '9 PM' },
		{ v: '22', d: '10 PM' },
		{ v: '23', d: '11 PM' },
	]

	const DOM_OPTS = [
		{ v: '*', d: 'every day' },
		...Array.from({ length: 31 }, (_, i) => ({ v: String(i + 1), d: ordinal(i + 1) })),
	]

	const MONTH_OPTS = [
		{ v: '*',  d: 'every month' },
		{ v: '1',  d: 'January' },
		{ v: '2',  d: 'February' },
		{ v: '3',  d: 'March' },
		{ v: '4',  d: 'April' },
		{ v: '5',  d: 'May' },
		{ v: '6',  d: 'June' },
		{ v: '7',  d: 'July' },
		{ v: '8',  d: 'August' },
		{ v: '9',  d: 'September' },
		{ v: '10', d: 'October' },
		{ v: '11', d: 'November' },
		{ v: '12', d: 'December' },
	]

	const DOW_OPTS = [
		{ v: '*', d: 'every day' },
		{ v: '0', d: 'Sunday' },
		{ v: '1', d: 'Monday' },
		{ v: '2', d: 'Tuesday' },
		{ v: '3', d: 'Wednesday' },
		{ v: '4', d: 'Thursday' },
		{ v: '5', d: 'Friday' },
		{ v: '6', d: 'Saturday' },
	]

	let cronParts = $derived(
		schedule.trim() && schedule.trim().split(/\s+/).length === 5
			? schedule.trim().split(/\s+/)
			: ['0', '9', '*', '*', '*']
	)

	function getPartValues(index: number): Set<string> {
		const part = cronParts[index]
		if (!part || part === '*') return new Set(['*'])
		return new Set(part.split(',').filter(Boolean))
	}

	function toggleCronValue(index: number, value: string, checked: boolean) {
		const vals = getPartValues(index)
		if (value === '*') {
			vals.clear(); vals.add('*')
		} else if (checked) {
			vals.delete('*'); vals.add(value)
		} else {
			vals.delete(value)
			if (vals.size === 0) vals.add('*')
		}
		const parts = [...cronParts]
		parts[index] = vals.has('*') ? '*' : [...vals].sort((a, b) => parseInt(a) - parseInt(b)).join(',')
		schedule = parts.join(' ')
	}

	function describeCron(parts: string[]): string {
		const [min, hour, dom, month, dow] = parts
		const DOW_NAMES = ['Sun','Mon','Tue','Wed','Thu','Fri','Sat']
		const MON_NAMES = ['','Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec']
		const fmt = (h: number) => { const h12 = h === 0 ? 12 : h > 12 ? h - 12 : h; return `${h12}${h < 12 ? 'am' : 'pm'}` }

		if (parts.every(p => p === '*')) return 'every minute — runs very frequently'

		let time = ''
		if (min !== '*' && hour !== '*') {
			const hs = hour.split(','), ms = min.split(',')
			if (hs.length === 1 && ms.length === 1) {
				const h = parseInt(hs[0]), m = parseInt(ms[0])
				const h12 = h === 0 ? 12 : h > 12 ? h - 12 : h
				time = `at ${h12}:${m.toString().padStart(2, '0')} ${h < 12 ? 'AM' : 'PM'}`
			} else {
				time = `at :${ms.map(m => m.padStart(2,'0')).join('/')} past ${hs.map(h => fmt(parseInt(h))).join(' & ')}`
			}
		} else if (min !== '*') {
			time = `at :${min.split(',').map(m => m.padStart(2,'0')).join('/')} past every hour`
		} else if (hour !== '*') {
			time = `every minute of ${hour.split(',').map(h => fmt(parseInt(h))).join(' & ')}`
		} else {
			time = 'every minute'
		}

		const dayPart = dow !== '*'
			? dow.split(',').map(v => DOW_NAMES[parseInt(v)] ?? v).join(', ')
			: dom !== '*'
			? dom.split(',').map(v => ordinal(parseInt(v))).join(', ')
			: ''

		const monthPart = month !== '*'
			? month.split(',').map(v => MON_NAMES[parseInt(v)] ?? v).join(', ')
			: ''

		return [time, dayPart, monthPart].filter(Boolean).join(' · ')
	}

	// ── Save / Run ───────────────────────────────────────────────────────────

	let saving    = $state(false)
	let saveError = $state('')

	async function save(): Promise<boolean> {
		saving = true; saveError = ''
		try {
			const updated: Workflow = { ...workflow, name, schedule: schedule.trim() || null, enabled, steps }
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
	let runStatus  = $state<RunStatus>('idle')
	let runError   = $state('')
	let runLog     = $state<string[]>([])
	let liveOutput = $state('')
	let liveEl     = $state<HTMLElement | null>(null)
	let validationMessage = $state('')
	const RUN_MODE_KEY = 'assistant.workflowRunMode'
	let runMode = $state<RunMode>(
		typeof localStorage !== 'undefined'
			? normalizeRunMode(localStorage.getItem(RUN_MODE_KEY))
			: 'balanced',
	)

	$effect(() => {
		if (typeof localStorage !== 'undefined') localStorage.setItem(RUN_MODE_KEY, runMode)
	})

	async function stop() {
		await fetch(`/api/workflows/${workflow.id}/run`, { method: 'DELETE' })
	}

	async function validateSavedWorkflow() {
		validationMessage = ''
		const res = await fetch(`/api/workflows/${workflow.id}/validate`)
		if (!res.ok) {
			validationMessage = await res.text()
			return
		}
		const result = await res.json()
		const warnings = result.warnings?.length ? ` warnings: ${result.warnings.join(' ')}` : ''
		validationMessage = result.ok ? `validation ok.${warnings}` : `validation failed: ${result.errors.join(' ')}${warnings}`
	}

	function notify(title: string, body: string) {
		if (typeof document === 'undefined' || document.visibilityState === 'visible') return
		if (typeof Notification === 'undefined' || Notification.permission !== 'granted') return
		new Notification(title, { body })
	}

	async function run() {
		const ok = await save()
		if (!ok) { runStatus = 'error'; runError = saveError || 'Save failed'; return }
		runStatus = 'running'; runError = ''; runLog = []; liveOutput = ''
		execState = new Map()
		try {
			const res = await fetch(`/api/workflows/${workflow.id}/run`, {
				method: 'POST',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({ mode: runMode }),
			})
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

	// On mount (and on workflow change), reconnect to any active or recent run.
	$effect(() => {
		const id = workflow.id
		let cancelled = false

		async function reconnect() {
			try {
				const res = await fetch(`/api/workflows/${id}/run`)
				if (!res.ok || !res.body || cancelled) return

				runStatus = 'running'; runError = ''; runLog = []; liveOutput = ''; execState = new Map()

				const reader = res.body.getReader()
				const decoder = new TextDecoder()
				let buffer = ''
				while (!cancelled) {
					const { done, value } = await reader.read()
					if (done || cancelled) break
					buffer += decoder.decode(value, { stream: true })
					const lines = buffer.split('\n')
					buffer = lines.pop() ?? ''
					for (const line of lines) {
						if (!line.startsWith('data: ')) continue
						try { handleEvent(JSON.parse(line.slice(6))) } catch {}
					}
				}
				if (!cancelled && runStatus === 'running') runStatus = 'idle'
			} catch { /* no active run */ }
		}

		reconnect()
		return () => { cancelled = true }
	})

	function handleEvent(event: ExecutionEvent | { type: 'error'; error: string } | { type: 'registry:truncated'; dropped: number }) {
		const m = new Map(execState)
		switch (event.type) {
			case 'registry:truncated': runLog = [...runLog, `! ${event.dropped} earlier event${event.dropped === 1 ? '' : 's'} dropped before reconnect`]; break
			case 'node:start':    m.set(event.id, { status: 'running' }); runLog = [...runLog, `> ${event.label}`]; liveOutput = ''; break
			case 'node:token':    liveOutput += event.text; if (liveEl) liveEl.scrollTop = liveEl.scrollHeight; break
			case 'node:complete': m.set(event.id, { status: 'completed', output: event.output }); runLog = [...runLog, `✓ ${event.label}`]; break
			case 'node:skip':     m.set(event.id, { status: 'skipped' }); break
			case 'node:warn':     runLog = [...runLog, `! ${event.label}: ${event.warning}`]; break
			case 'node:error':    m.set(event.id, { status: 'error', output: event.error }); runLog = [...runLog, `✗ ${event.label}`]; runStatus = 'error'; runError = event.error; notify(`${workflow.name} failed`, event.error); break
			case 'magi:output':   magiStore.set({ stepId: event.id, label: event.label, output: event.output, timestamp: new Date().toISOString() }); break
			case 'done':          runStatus = 'done'; runLog = [...runLog, '-- done --']; notify(`${workflow.name} finished`, 'Workflow run completed'); break
			case 'error':         runStatus = 'error'; runError = (event as any).error; notify(`${workflow.name} failed`, runError); break
		}
		execState = m
	}
</script>

<div class="card" class:editing>

	<!-- Card header -->
	<div class="card-header">
		{#if editing}
			<div class="name-row">
				<input class="name-input" bind:value={name} placeholder="workflow name" />
				<span class="slug-badge">{workflow.id}</span>
			</div>
		{:else}
			<span class="wf-name">{name || 'untitled'}</span>
		{/if}
		<div class="header-actions">
			{#if editing}
				<button class="danger" onclick={cancelEdit}>cancel</button>
			{:else}
				<button onclick={openEdit}>edit</button>
			{/if}
				{#if runStatus === 'running'}
					<button class="danger" onclick={stop}>■ stop</button>
				{:else}
					<label class="run-mode">
						<span>mode</span>
						<select bind:value={runMode}>
							<option value="fast">fast</option>
							<option value="balanced">balanced</option>
							<option value="deep">deep</option>
						</select>
					</label>
					<button onclick={validateSavedWorkflow}>check</button>
					<button class="accent" onclick={run}>▶ run</button>
				{/if}
			{#if editing}
				<button class="danger" onclick={ondelete}>del</button>
			{/if}
		</div>
	</div>

	<!-- Edit toolbar (only when editing) -->
	{#if editing}
		<div class="toolbar">
			<button onclick={() => addNodeAfter(selectedId, 'prompt')}>+ prompt</button>
			<button onclick={() => addNodeAfter(selectedId, 'condition')}>+ cond</button>
			<button onclick={() => addNodeAfter(selectedId, 'loop')}>+ loop</button>
			<button onclick={() => addNodeAfter(selectedId, 'until')}>+ until</button>
			<button onclick={() => addNodeAfter(selectedId, 'magi')}>+ magi</button>
			<button onclick={() => addNodeAfter(selectedId, 'shell')}>+ shell</button>
			{#if selectedId}
				<button class="danger" onclick={() => deleteNode(selectedId!)}>delete node</button>
			{/if}
			<div class="spacer"></div>
			<button class="accent" onclick={save} disabled={saving}>{saving ? 'saving…' : 'save'}</button>
		</div>
	{/if}

	<!-- Banners -->
		{#if saveError}<div class="banner err">{saveError}</div>{/if}
		{#if validationMessage}<div class="banner">{validationMessage}</div>{/if}
	{#if runStatus === 'error' && runError}
		<div class="banner err">
			error: {runError}
			<button class="banner-dismiss" onclick={() => { runStatus = 'idle'; runError = '' }}>✕</button>
		</div>
	{/if}
	{#if runStatus === 'done'}
		<div class="banner ok">
			-- run complete --
			<button class="banner-dismiss" onclick={() => { runStatus = 'idle' }}>✕</button>
		</div>
	{/if}

	<!-- Flow rows (CSS-grid per row, no table) -->
	<div class="canvas" role="presentation"
		onclick={(e) => { if (editing && e.target === e.currentTarget) selectedId = null }}
		onkeydown={(e) => { if (e.key === 'Escape') selectedId = null }}
	>
		{#if steps.length === 0}
			<span class="canvas-empty">{editing ? 'add a step above to get started' : 'empty'}</span>
		{:else}
			<div class="rows" role="list">
				{#each rows as row (row.kind === 'step' ? `s:${row.step.id}` : `b:${row.parentId}:${row.label}`)}
					{#if row.kind === 'step'}
						{@const es = execState.get(row.step.id)}
						<!-- svelte-ignore a11y_click_events_have_key_events -->
						<!-- svelte-ignore a11y_no_noninteractive_element_interactions -->
						<div
							class="row step"
							role="listitem"
							class:selected={selectedId === row.step.id}
							class:running={es?.status === 'running'}
							class:completed={es?.status === 'completed'}
							class:skipped={es?.status === 'skipped'}
							class:errored={es?.status === 'error'}
							class:clickable={editing}
							onclick={(e) => { if (editing) { e.stopPropagation(); selectedId = row.step.id } }}
						>{#if row.step.retrospective === true}<span class="retro-badge" title="retrospective enabled">⟲</span>{/if}<span class="prefix">{row.prefix}</span><span class="glyph">{stepGlyph(row.step.type)}</span> {row.step.id}{#if es?.status === 'running'}<span class="status-glyph running"> ▶</span>{:else if es?.status === 'completed'}<span class="status-glyph completed"> ✓</span>{:else if es?.status === 'error'}<span class="status-glyph errored"> ✗</span>{:else if es?.status === 'skipped'}<span class="status-glyph skipped"> −</span>{/if}</div>
					{:else}
						<div class="row branch-label" role="listitem"><span class="prefix">{row.prefix}</span><span class="branch-text {row.label.toLowerCase()}">{row.label}</span></div>
					{/if}
				{/each}
			</div>
		{/if}
	</div>

	<!-- Run log -->
	{#if runLog.length}
		<div class="run-log">
			<span class="log-line">{runLog[runLog.length - 1]}</span>
		</div>
	{/if}

	<!-- Live LLM output -->
	{#if runStatus === 'running' || liveOutput}
		<div class="live-output" bind:this={liveEl}>
			<pre class="live-pre">{liveOutput || ' '}</pre>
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
				<label>
					<span>output type</span>
					<select value={(s.config as PromptStepConfig).outputType ?? 'text'}
						onchange={(e) => patchConfig(s.id, { outputType: (e.target as HTMLSelectElement).value })}>
						<option value="text">text</option>
						<option value="json">json</option>
					</select>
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
				<label>
					<span>concurrency</span>
					<input type="number" min="1" step="1"
						value={(s.config as LoopStepConfig).concurrency ?? 1}
						oninput={(e) => patchConfig(s.id, { concurrency: Math.max(1, parseInt((e.target as HTMLInputElement).value) || 1) })} />
				</label>
				<button onclick={() => addNodeAfter(null, 'prompt', { branch: 'body', loopId: s.id })}>+ body step</button>

			{:else if s.type === 'until'}
				<label>
					<span>exit condition (yes / no question — last body output is supplied as context)</span>
					<textarea rows="4"
						value={(s.config as UntilStepConfig).condition}
						oninput={(e) => patchConfig(s.id, { condition: (e.target as HTMLTextAreaElement).value })}
					></textarea>
				</label>
				<label>
					<span>max iterations</span>
					<input type="number" min="1" step="1"
						value={(s.config as UntilStepConfig).maxIterations}
						oninput={(e) => patchConfig(s.id, { maxIterations: Math.max(1, parseInt((e.target as HTMLInputElement).value) || 1) })} />
				</label>
				{@render templateRef()}
				<button onclick={() => addNodeAfter(null, 'prompt', { branch: 'body', loopId: s.id })}>+ body step</button>

			{:else if s.type === 'shell'}
				<label>
					<span>command (templates supported, e.g. {'{{step.output}}'})</span>
					<textarea rows="4"
						value={(s.config as ShellStepConfig).command}
						oninput={(e) => patchConfig(s.id, { command: (e.target as HTMLTextAreaElement).value })}
					></textarea>
				</label>
				<label>
					<span>cwd (optional)</span>
					<input value={(s.config as ShellStepConfig).cwd ?? ''}
						oninput={(e) => patchConfig(s.id, { cwd: (e.target as HTMLInputElement).value || undefined })} />
				</label>
				<label>
					<span>timeout seconds (default 30)</span>
					<input type="number" min="1" step="1"
						value={(s.config as ShellStepConfig).timeout ?? 30}
						oninput={(e) => patchConfig(s.id, { timeout: Math.max(1, parseInt((e.target as HTMLInputElement).value) || 30) })} />
				</label>
				{#if execState.get(s.id)?.output}
					<div class="output-block">{execState.get(s.id)?.output}</div>
				{/if}
				{@render templateRef()}

			{:else if s.type === 'magi'}
				<label>
					<span>prompt</span>
					<textarea rows="14"
						value={(s.config as MagiStepConfig).prompt}
						oninput={(e) => patchConfig(s.id, { prompt: (e.target as HTMLTextAreaElement).value })}
					></textarea>
				</label>
				<label>
					<span>output type</span>
					<select value={(s.config as MagiStepConfig).outputType ?? 'text'}
						onchange={(e) => patchConfig(s.id, { outputType: (e.target as HTMLSelectElement).value })}>
						<option value="text">text</option>
						<option value="json">json</option>
					</select>
				</label>
				{#if execState.get(s.id)?.output}
					<div class="output-block">{execState.get(s.id)?.output}</div>
				{/if}
				{@render templateRef()}
			{/if}

			<label class="retro-toggle">
				<input
					type="checkbox"
					checked={s.retrospective === true}
					onchange={(e) => patchStep(s.id, { retrospective: (e.target as HTMLInputElement).checked ? true : undefined } as Partial<FlowStep>)}
				/>
				<span>retrospective — log this step's tool trail and run a per-step retrospective after it finishes</span>
			</label>

			<label>
				<span>step timeout seconds (0 = no limit)</span>
				<input
					type="number"
					min="0"
					max="3600"
					step="1"
					value={s.timeout ?? 0}
					oninput={(e) => {
						const raw = parseInt((e.target as HTMLInputElement).value)
						const timeout = Math.max(0, Math.min(3600, Number.isFinite(raw) ? raw : 0))
						patchStep(s.id, { timeout: timeout > 0 ? timeout : undefined } as Partial<FlowStep>)
					}}
				/>
			</label>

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
			<div class="status-top">
				<label class="sched-toggle">
					<input type="checkbox"
						checked={!!schedule.trim()}
						onchange={(e) => { schedule = (e.target as HTMLInputElement).checked ? '0 9 * * *' : '' }}
					/>
					<span>run on schedule</span>
				</label>
				<div class="spacer"></div>
				<label class="enabled-label">
					<input type="checkbox" bind:checked={enabled} />
					<span>enabled</span>
				</label>
				<span class="dim">{steps.length} step{steps.length !== 1 ? 's' : ''}</span>
			</div>

			{#if schedule.trim()}
				<div class="cron-fields">
					{#each [
						{ label: 'minute',       opts: MINUTE_OPTS, i: 0 },
						{ label: 'hour',         opts: HOUR_OPTS,   i: 1 },
						{ label: 'day of month', opts: DOM_OPTS,    i: 2 },
						{ label: 'month',        opts: MONTH_OPTS,  i: 3 },
						{ label: 'day of week',  opts: DOW_OPTS,    i: 4 },
					] as field}
						<div class="cron-field">
							<span class="cron-field-name">{field.label}</span>
							<div class="cron-opts">
								{#each field.opts as o}
									<label class="cron-opt" class:cron-opt-star={o.v === '*'} class:cron-opt-on={getPartValues(field.i).has(o.v)}>
										<input
											type="checkbox"
											checked={getPartValues(field.i).has(o.v)}
											onchange={(e) => toggleCronValue(field.i, o.v, (e.target as HTMLInputElement).checked)}
										/>
										<span class="co-val">{o.v === '*' ? '∗' : o.v}</span>
										<span class="co-desc">{o.d}</span>
									</label>
								{/each}
							</div>
						</div>
					{/each}
				</div>
				<div class="cron-desc">
					<code class="cron-raw">{schedule}</code>
					<span class="cron-human">— {describeCron(cronParts)}</span>
				</div>
			{/if}
		</div>
	{/if}
</div>

{#snippet templateRef()}
	<div class="ref-block">
		<button class="ref-toggle dim" onclick={() => (refOpen = !refOpen)}>
			{refOpen ? '▾' : '▸'} template vars
		</button>
			{#if refOpen}
				<div class="ref-body">
				<div class="ref-section">
					<div class="ref-row"><code>{'{{step-id.output}}'}</code><span>output of any step</span></div>
					<div class="ref-row"><code>{'{{step-id.json}}'}</code><span>JSON-escaped step output</span></div>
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

	.name-row { display: flex; flex-direction: column; gap: 0.15rem; flex: 1; min-width: 0; }

	.slug-badge {
		font-size: 0.7rem;
		color: #1a7a1a;
		font-family: monospace;
		padding: 0 0.2rem;
	}

	.header-actions { display: flex; align-items: center; gap: 0.35rem; flex-shrink: 0; }

	.run-mode {
		display: flex;
		align-items: center;
		gap: 0.25rem;
		color: #1a8a1a;
		font-size: 0.8rem;
	}

	.run-mode span {
		text-transform: uppercase;
	}

	.run-mode select {
		font-size: 0.85rem;
		padding: 0.15rem 0.3rem;
	}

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
	.banner { padding: 0.25rem 0.75rem; font-size: 0.85rem; display: flex; align-items: center; justify-content: space-between; }
	.banner.err { color: #ff3333; }
	.banner.ok  { color: #33ff33; }
	.banner-dismiss { background: none; border: none; cursor: pointer; font-size: 0.85rem; padding: 0 0.25rem; margin-left: 0.5rem; color: inherit; opacity: 0.7; line-height: 1; }
	.banner-dismiss:hover { opacity: 1; }

	/* ── Canvas ── */
	.canvas {
		padding: 0.5rem 0.5rem;
		overflow-x: auto;
		overflow-y: visible;
	}

	.canvas-empty {
		color: #1a4a1a;
		font-size: 0.85rem;
		padding: 0.5rem 0.75rem;
	}

	/* ── Flow rows ── */
	.rows { display: flex; flex-direction: column; }

	.row {
		font-family: monospace;
		font-size: 0.95rem;
		padding: 0 0.5rem;
		white-space: nowrap;
		overflow: hidden;
		text-overflow: ellipsis;
	}

	.row .prefix {
		color: #1a6a1a;
		user-select: none;
	}
	/* Fixed-width slot so glyph width variation (» vs ↺ vs ⁇ etc) doesn't
	   shift the id text from row to row. */
	.row .glyph {
		display: inline-block;
		width: 1.4em;
		text-align: center;
		color: #1a8a1a;
	}

	/* Status glyph trails the id, stays inline. */
	.status-glyph { font-family: monospace; }
	.status-glyph.running   { color: #00ffff; animation: blink 0.8s step-end infinite; }
	.status-glyph.completed { color: #33ff33; }
	.status-glyph.errored   { color: #ff3333; }
	.status-glyph.skipped   { color: #1a4a1a; }

	/* Retro badge floats to the far right of the row (out of flow so it
	   doesn't disturb prefix alignment). */
	.retro-badge {
		float: right;
		color: #ffb000;
		cursor: help;
		margin-left: 0.5rem;
	}

	.row.step.clickable { cursor: pointer; }
	.row.step.clickable:hover { background: #0a1a0a; color: #66ff66; }

	.row.step.selected {
		background: #1a1200;
		color: #ffb000;
	}
	.row.step.selected .prefix { color: #8a5000; }
	.row.step.selected .glyph  { color: #ffb000; }

	.row.step.running   { color: #00ffff; }
	.row.step.completed { color: #33ff33; }
	.row.step.errored   { color: #ff6666; }
	.row.step.skipped   { color: #1a4a1a; }

	.row.branch-label .branch-text.yes { color: #33ff33; font-weight: bold; }
	.row.branch-label .branch-text.no  { color: #ff6666; font-weight: bold; }

	@keyframes blink { 50% { opacity: 0.35; } }

	/* ── Run log ── */
	.run-log {
		display: flex;
		flex-direction: column;
		gap: 0.1rem;
		padding: 0.4rem 0.75rem;
		border-top: 1px solid #0f2f0f;
	}
	.log-line { font-size: 0.85rem; color: #1a8a1a; }

	/* ── Live output ── */
	.live-output {
		max-height: 220px;
		overflow-y: auto;
		border-top: 1px solid #0f2f0f;
		background: #050505;
	}
	.live-pre {
		margin: 0;
		padding: 0.5rem 0.75rem;
		color: #1a8a1a;
		font-family: monospace;
		font-size: 0.82rem;
		white-space: pre-wrap;
		word-break: break-word;
		line-height: 1.5;
	}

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

	.retro-toggle {
		display: flex; flex-direction: row; align-items: center;
		gap: 0.4rem; cursor: pointer;
		padding-top: 0.35rem;
		border-top: 1px solid #4a3000;
	}
	.retro-toggle input { width: auto; }
	.retro-toggle span  { color: #8a5000; font-size: 0.85rem; }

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
		flex-direction: column;
		gap: 0.5rem;
		padding: 0.5rem 0.75rem;
		border-top: 1px solid #0f2f0f;
		font-size: 0.85rem;
	}

	.status-top {
		display: flex;
		align-items: center;
		gap: 0.5rem;
	}

	.dim { color: #1a6a1a; }

	.sched-toggle {
		display: flex; align-items: center; gap: 0.3rem; cursor: pointer;
	}
	.sched-toggle input { width: auto; }
	.sched-toggle span  { color: #1a6a1a; }

	.enabled-label {
		display: flex; flex-direction: row; align-items: center;
		gap: 0.3rem; cursor: pointer;
	}
	.enabled-label input { width: auto; }
	.enabled-label span  { color: #1a6a1a; }

	.cron-fields {
		display: flex;
		gap: 1rem;
		flex-wrap: wrap;
		align-items: flex-start;
	}

	.cron-field {
		display: flex;
		flex-direction: column;
		gap: 0.3rem;
	}

	.cron-field-name {
		font-size: 0.75rem;
		color: #1a6a1a;
		text-transform: uppercase;
		letter-spacing: 0.05em;
	}

	.cron-opts {
		display: flex;
		flex-direction: column;
		gap: 0.1rem;
	}

	.cron-opt {
		display: flex;
		align-items: baseline;
		gap: 0.35rem;
		cursor: pointer;
		padding: 0.05rem 0.25rem;
		border: 1px solid transparent;
		border-radius: 2px;
	}
	.cron-opt:hover { border-color: #1a4a1a; }
	.cron-opt-on    { background: #0d1a0d; border-color: #1a4a1a !important; }
	.cron-opt-star  { border-bottom: 1px solid #0f2f0f; margin-bottom: 0.2rem; padding-bottom: 0.2rem; border-radius: 0; }
	.cron-opt-star.cron-opt-on { background: #0a150a; }

	.cron-opt input[type="checkbox"] { width: auto; accent-color: #33ff33; cursor: pointer; }

	.co-val  { font-size: 0.85rem; color: #33ff33; min-width: 1.8rem; font-family: monospace; }
	.co-desc { font-size: 0.8rem;  color: #1a8a1a; }

	.cron-desc {
		display: flex;
		align-items: baseline;
		gap: 0.5rem;
		flex-wrap: wrap;
	}

	.cron-raw   { color: #33ff33; font-size: 0.85rem; }
	.cron-human { color: #1a8a1a; font-size: 0.85rem; }
</style>

<script lang="ts">
	import { onDestroy, onMount } from "svelte"
	import { AVATAR_RAMP_TICK_MS, avatarRuleValueAt } from "$lib/avatar-rule-value"
	import { clientId } from "$lib/client-id"
	import { errorMessage } from "$lib/errors"
	import type {
		AvatarExpressionRule,
		AvatarRuleOptions,
		AvatarStatus,
		AvatarValue,
	} from "$lib/types/avatar"

	type NumericRuleKey =
		| "rangeMin"
		| "rangeMax"
		| "finalRangeMin"
		| "finalRangeMax"
		| "rampTimeSeconds"
		| "holdSeconds"
		| "priority"

	let rules = $state<AvatarExpressionRule[]>([])
	let expressions = $state<Record<string, string>>({})
	let options = $state<AvatarRuleOptions>({ triggers: [], tools: [], tasks: [] })
	let status = $state<AvatarStatus | null>(null)
	let selectedId = $state("")
	let draft = $state<AvatarExpressionRule | null>(null)
	let loading = $state(false)
	let saving = $state(false)
	let testing = $state(false)
	let error = $state("")
	let notice = $state("")
	let testAbortController: AbortController | null = null

	const expressionNames = $derived(Object.keys(expressions).sort())
	const selectedTrigger = $derived(options.triggers.find((trigger) => trigger.eventType === draft?.eventType) ?? null)
	const selectedToolDescription = $derived(options.tools.find((tool) => tool.name === draft?.filter.toolName)?.description ?? "")
	const expressionNote = $derived(draft ? expressions[draft.expression] ?? "" : "")

	onMount(() => {
		void refresh()
	})

	onDestroy(() => {
		testAbortController?.abort()
	})

	async function refresh() {
		loading = true
		error = ""
		notice = ""
		try {
			const [expressionRes, ruleRes, triggerRes] = await Promise.all([
				fetch("/api/avatar/expressions"),
				fetch("/api/avatar/rules"),
				fetch("/api/avatar/triggers"),
			])
			if (!ruleRes.ok) throw new Error(await ruleRes.text())
			if (!triggerRes.ok) throw new Error(await triggerRes.text())
			options = await triggerRes.json()
			const expressionData = await expressionRes.json()
			if (expressionRes.ok && expressionData.ok) {
				expressions = expressionData.expressions ?? {}
				status = expressionData.status ?? null
			} else {
				expressions = {}
				status = null
				notice = expressionData.error ?? "Avatar kiosk is unavailable."
			}
			const ruleData = await ruleRes.json()
			rules = Array.isArray(ruleData.rules) ? ruleData.rules : []
			if (!selectedId && rules[0]) selectRule(rules[0].id)
		} catch (err: unknown) {
			error = errorMessage(err)
		} finally {
			loading = false
		}
	}

	function selectRule(id: string) {
		selectedId = id
		const rule = rules.find((item) => item.id === id)
		draft = rule ? cloneRule(rule) : null
	}

	function addRule(preset?: Partial<AvatarExpressionRule>) {
		const trigger = options.triggers.find((item) => item.eventType === preset?.eventType)
			?? options.triggers.find((item) => item.eventType === "llm.request.started")
			?? options.triggers[0]
		const expression = preset?.expression ?? expressionNames[0] ?? "thinking"
		const next: AvatarExpressionRule = {
			id: clientId("avatar-rule"),
			enabled: true,
			name: preset?.name ?? trigger?.label ?? "Avatar rule",
			eventType: trigger?.eventType ?? "llm.request.started",
			filter: { ...(trigger?.defaultFilter ?? {}), ...(preset?.filter ?? {}) },
			expression,
			rangeMin: preset?.rangeMin ?? 0.45,
			rangeMax: preset?.rangeMax ?? preset?.rangeMin ?? 0.45,
			finalRangeMin: preset?.finalRangeMin ?? preset?.rangeMin ?? 0.45,
			finalRangeMax: preset?.finalRangeMax ?? preset?.rangeMax ?? preset?.rangeMin ?? 0.45,
			rampTimeSeconds: preset?.rampTimeSeconds ?? 0,
			restore: preset?.restore ?? "previous",
			holdSeconds: preset?.holdSeconds ?? 0,
			priority: preset?.priority ?? rules.length,
			updatedAt: Date.now(),
		}
		rules = [...rules, next]
		selectRule(next.id)
	}

	function addSubtlePreset() {
		const presets: Partial<AvatarExpressionRule>[] = [
			{
				name: "Thinking deepens",
				eventType: "llm.request.started",
				expression: "thinking",
				rangeMin: 0.35,
				rangeMax: 0.35,
				finalRangeMin: 1,
				finalRangeMax: 1,
				rampTimeSeconds: 60,
				priority: 20,
			},
			{
				name: "Searching the web",
				eventType: "tool.call.started",
				filter: { toolName: "read_url" },
				expression: "searching",
				rangeMin: 0.25,
				rangeMax: 0.45,
				finalRangeMin: 0.65,
				finalRangeMax: 0.9,
				rampTimeSeconds: 30,
				priority: 40,
			},
			{
				name: "Tool error concern",
				eventType: "tool.call.finished",
				filter: { errorOnly: true },
				expression: "concerned",
				rangeMin: 0.85,
				rangeMax: 0.85,
				finalRangeMin: 0.85,
				finalRangeMax: 0.85,
				holdSeconds: 3,
				priority: 100,
			},
		]
		const added = presets.map((preset) => ({
			id: clientId("avatar-rule"),
			enabled: true,
			filter: {},
			restore: "previous" as const,
			updatedAt: Date.now(),
			rangeMin: 0.4,
			rangeMax: 0.4,
			finalRangeMin: 0.4,
			finalRangeMax: 0.4,
			rampTimeSeconds: 0,
			priority: rules.length,
			...preset,
		})) as AvatarExpressionRule[]
		rules = [...rules, ...added]
		selectRule(added[0].id)
	}

	function deleteRule(id: string) {
		rules = rules.filter((rule) => rule.id !== id)
		if (selectedId === id) {
			const next = rules[0]
			selectedId = ""
			draft = null
			if (next) selectRule(next.id)
		}
	}

	function applyDraft() {
		if (!draft) return
		const normalized = normalizeDraft(draft)
		rules = rules.map((rule) => rule.id === normalized.id ? normalized : rule)
		draft = cloneRule(normalized)
		selectedId = normalized.id
	}

	async function saveRules() {
		if (draft) applyDraft()
		saving = true
		error = ""
		notice = ""
		try {
			const res = await fetch("/api/avatar/rules", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify(rules),
			})
			if (!res.ok) throw new Error(await res.text())
			const data = await res.json()
			rules = data.rules ?? []
			if (selectedId) selectRule(selectedId)
			notice = "Avatar rules saved."
		} catch (err: unknown) {
			error = errorMessage(err)
		} finally {
			saving = false
		}
	}

	async function testDraft() {
		if (!draft) return
		if (testing) {
			cancelTest()
			return
		}
		const rule = normalizeDraft(draft)
		draft = cloneRule(rule)
		const controller = new AbortController()
		testAbortController = controller
		testing = true
		error = ""
		notice = ""
		try {
			const sampleTimes = rampSampleTimes(rule)
			for (let index = 0; index < sampleTimes.length; index += 1) {
				const elapsedMs = sampleTimes[index]
				const value = avatarRuleValueAt(rule, elapsedMs)
				status = await sendTestExpression(rule.expression, value, controller.signal)
				notice = rampPreviewNotice(rule, elapsedMs, value)
				const nextElapsedMs = sampleTimes[index + 1]
				if (nextElapsedMs !== undefined) {
					await sleep(nextElapsedMs - elapsedMs, controller.signal)
				}
			}
			notice = rule.rampTimeSeconds > 0 ? "Ramp preview complete." : "Preview sent."
		} catch (err: unknown) {
			if (isAbortError(err)) return
			error = errorMessage(err)
		} finally {
			if (testAbortController === controller) {
				testAbortController = null
				testing = false
			}
		}
	}

	function cancelTest() {
		testAbortController?.abort()
		testAbortController = null
		testing = false
		notice = "Ramp preview stopped."
	}

	async function sendTestExpression(expression: string, value: AvatarValue, signal: AbortSignal): Promise<AvatarStatus | null> {
		const res = await fetch("/api/avatar/test", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ expression, value }),
			signal,
		})
		if (!res.ok) throw new Error(await res.text())
		const data = await res.json()
		return data.status ?? null
	}

	function rampSampleTimes(rule: AvatarExpressionRule): number[] {
		const durationMs = Math.max(0, rule.rampTimeSeconds * 1000)
		if (durationMs <= 0) return [0]
		const times = []
		for (let elapsedMs = 0; elapsedMs < durationMs; elapsedMs += AVATAR_RAMP_TICK_MS) {
			times.push(elapsedMs)
		}
		if (times[times.length - 1] !== durationMs) times.push(durationMs)
		return times
	}

	function rampPreviewNotice(rule: AvatarExpressionRule, elapsedMs: number, value: AvatarValue): string {
		if (rule.rampTimeSeconds <= 0) return `Preview sent: ${avatarValueSummary(value)}.`
		return `Previewing ramp ${Math.round(elapsedMs / 1000)}s/${rule.rampTimeSeconds}s: ${avatarValueSummary(value)}.`
	}

	function avatarValueSummary(value: AvatarValue): string {
		return Array.isArray(value) ? `${fixed(value[0])}-${fixed(value[1])}` : fixed(value)
	}

	function sleep(ms: number, signal: AbortSignal): Promise<void> {
		return new Promise((resolve, reject) => {
			const timeout = window.setTimeout(resolve, Math.max(0, ms))
			signal.addEventListener("abort", () => {
				window.clearTimeout(timeout)
				reject(new DOMException("Ramp preview stopped.", "AbortError"))
			}, { once: true })
		})
	}

	function isAbortError(err: unknown): boolean {
		return err instanceof DOMException && err.name === "AbortError"
	}

	function onTriggerChange(event: Event) {
		if (!draft) return
		const eventType = (event.target as HTMLSelectElement).value
		const trigger = options.triggers.find((item) => item.eventType === eventType)
		draft = {
			...draft,
			eventType,
			name: draft.name || trigger?.label || "Avatar rule",
			filter: { ...(trigger?.defaultFilter ?? {}) },
		}
	}

	function updateFilter(key: "toolName" | "taskId" | "stepId" | "channel", value: string) {
		if (!draft) return
		draft = {
			...draft,
			filter: { ...draft.filter, [key]: value || undefined },
		}
	}

	function updateErrorOnly(checked: boolean) {
		if (!draft) return
		draft = {
			...draft,
			filter: { ...draft.filter, errorOnly: checked },
		}
	}

	function setNumeric(key: NumericRuleKey, value: string) {
		if (!draft) return
		const parsed = Number(value)
		draft = {
			...draft,
			[key]: Number.isFinite(parsed) ? parsed : 0,
		}
	}

	function normalizeDraft(rule: AvatarExpressionRule): AvatarExpressionRule {
		const rangeMin = clamp01(rule.rangeMin)
		const rangeMax = clamp01(rule.rangeMax)
		const finalRangeMin = clamp01(rule.finalRangeMin)
		const finalRangeMax = clamp01(rule.finalRangeMax)
		return {
			...rule,
			name: rule.name.trim() || selectedTrigger?.label || "Avatar rule",
			expression: rule.expression || expressionNames[0] || "thinking",
			rangeMin: Math.min(rangeMin, rangeMax),
			rangeMax: Math.max(rangeMin, rangeMax),
			finalRangeMin: Math.min(finalRangeMin, finalRangeMax),
			finalRangeMax: Math.max(finalRangeMin, finalRangeMax),
			rampTimeSeconds: Math.max(0, Number(rule.rampTimeSeconds) || 0),
			holdSeconds: normalizedHoldSeconds(rule.holdSeconds),
			priority: Math.floor(Number(rule.priority) || 0),
			updatedAt: Date.now(),
		}
	}

	function normalizedHoldSeconds(value: number): number {
		const parsed = Number(value)
		if (!Number.isFinite(parsed)) return 0
		return parsed === -1 ? -1 : Math.max(0, parsed)
	}

	function cloneRule(rule: AvatarExpressionRule): AvatarExpressionRule {
		return { ...rule, filter: { ...rule.filter } }
	}

	function clamp01(value: number): number {
		return Math.max(0, Math.min(1, Number(value) || 0))
	}

	function rangeSummary(rule: AvatarExpressionRule): string {
		const start = rule.rangeMin === rule.rangeMax
			? fixed(rule.rangeMin)
			: `${fixed(rule.rangeMin)}-${fixed(rule.rangeMax)}`
		const end = rule.finalRangeMin === rule.finalRangeMax
			? fixed(rule.finalRangeMin)
			: `${fixed(rule.finalRangeMin)}-${fixed(rule.finalRangeMax)}`
		return rule.rampTimeSeconds > 0 ? `${start} -> ${end} / ${rule.rampTimeSeconds}s` : start
	}

	function triggerLabel(eventType: string): string {
		return options.triggers.find((trigger) => trigger.eventType === eventType)?.label ?? eventType
	}

	function fixed(value: number): string {
		return clamp01(value).toFixed(2)
	}

	function markerLeft(value: number): string {
		return `${clamp01(value) * 100}%`
	}

	function ruleFilterLabel(rule: AvatarExpressionRule): string {
		if (rule.filter.toolName) return rule.filter.toolName
		if (rule.filter.taskId) return rule.filter.taskId
		if (rule.filter.stepId) return rule.filter.stepId
		if (rule.filter.channel) return rule.filter.channel
		if (rule.filter.errorOnly) return "error only"
		return "all"
	}

	function toolNameInOptions(name: string): boolean {
		return options.tools.some((tool) => tool.name === name)
	}
</script>

<section class="avatar-panel">
	<div class="avatar-header">
		<div>
			<span class="eyebrow">Avatar rules</span>
			<h2>Expression Map</h2>
		</div>
		<div class="status-strip">
			<span class:offline={!status}>{status ? "connected" : "offline"}</span>
			<strong>{status?.expression ?? "unknown"}</strong>
			<small>{status ? JSON.stringify(status.value) : "no live status"}</small>
		</div>
	</div>

	{#if error}
		<div class="banner error">{error}</div>
	{:else if notice}
		<div class="banner">{notice}</div>
	{/if}

	<div class="rule-shell">
		<aside class="rule-list" aria-label="Avatar rules">
			<div class="list-actions">
				<button onclick={() => addRule()} disabled={loading}>New Rule</button>
				<button class="secondary" onclick={addSubtlePreset} disabled={loading}>Preset</button>
			</div>
			{#if rules.length === 0}
				<div class="empty">
					<strong>No rules yet</strong>
					<span>Add a rule or start from the subtle preset.</span>
				</div>
			{:else}
				{#each rules as rule (rule.id)}
					<div class="rule-row" class:active={rule.id === selectedId}>
						<button class="rule-main" onclick={() => selectRule(rule.id)}>
							<span class:disabled={!rule.enabled}>{rule.name}</span>
							<small>{triggerLabel(rule.eventType)} · {ruleFilterLabel(rule)}</small>
							<em>{rule.expression} {rangeSummary(rule)}</em>
						</button>
						<button class="icon-button" aria-label="Delete rule" title="Delete rule" onclick={() => deleteRule(rule.id)}>x</button>
					</div>
				{/each}
			{/if}
		</aside>

		<section class="editor">
			{#if draft}
				<div class="editor-grid">
					<label class="check-row">
						<input type="checkbox" bind:checked={draft.enabled} />
						<span>Enabled</span>
					</label>
					<label>
						<span>Name</span>
						<input bind:value={draft.name} />
					</label>
					<label>
						<span>When Clara</span>
						<select value={draft.eventType} onchange={onTriggerChange}>
							{#each options.triggers as trigger}
								<option value={trigger.eventType}>{trigger.category} - {trigger.label}</option>
							{/each}
						</select>
					</label>

					{#if selectedTrigger?.filterKind === "tool"}
						<label>
							<span>Tool action</span>
							<select value={draft.filter.toolName ?? ""} onchange={(event) => updateFilter("toolName", event.currentTarget.value)}>
								<option value="">Any tool</option>
								{#if draft.filter.toolName && !toolNameInOptions(draft.filter.toolName)}
									<option value={draft.filter.toolName}>{draft.filter.toolName}</option>
								{/if}
								{#each options.tools as tool}
									<option value={tool.name}>{tool.name}</option>
								{/each}
							</select>
							{#if selectedToolDescription}
								<small class="field-hint">{selectedToolDescription}</small>
							{/if}
						</label>
					{:else if selectedTrigger?.filterKind === "task"}
						<label>
							<span>Task</span>
							<select value={draft.filter.taskId ?? ""} onchange={(event) => updateFilter("taskId", event.currentTarget.value)}>
								<option value="">Any task</option>
								{#each options.tasks as task}
									<option value={task.id}>{task.name}</option>
								{/each}
							</select>
						</label>
					{:else if selectedTrigger?.filterKind === "step"}
						<label>
							<span>Step id</span>
							<input value={draft.filter.stepId ?? ""} oninput={(event) => updateFilter("stepId", event.currentTarget.value)} placeholder="Any step" />
						</label>
					{:else if selectedTrigger?.filterKind === "channel"}
						<label>
							<span>Output channel</span>
							<select value={draft.filter.channel ?? "content"} onchange={(event) => updateFilter("channel", event.currentTarget.value)}>
								<option value="content">Answer</option>
								<option value="reasoning">Reasoning</option>
							</select>
						</label>
					{/if}

					{#if selectedTrigger?.filterKind === "error"}
						<label class="check-row">
							<input type="checkbox" checked={draft.filter.errorOnly === true} onchange={(event) => updateErrorOnly(event.currentTarget.checked)} />
							<span>Error only</span>
						</label>
					{/if}

					<label>
						<span>Expression</span>
						<select bind:value={draft.expression}>
							{#if expressionNames.length === 0}
								<option value={draft.expression}>{draft.expression}</option>
							{:else}
								{#each expressionNames as name}
									<option value={name}>{name}</option>
								{/each}
							{/if}
						</select>
					</label>
				</div>

				{#if expressionNote}
					<p class="expression-note">{expressionNote}</p>
				{/if}

				<div class="intensity">
					<div class="intensity-head">
						<span>Intensity Range</span>
						<strong>{rangeSummary(draft)}</strong>
					</div>
					<div class="ramp-track" aria-hidden="true">
						<span class="line"></span>
						<span class="marker start-min" style:left={markerLeft(draft.rangeMin)}></span>
						<span class="marker start-max" style:left={markerLeft(draft.rangeMax)}></span>
						<span class="marker final-min" style:left={markerLeft(draft.finalRangeMin)}></span>
						<span class="marker final-max" style:left={markerLeft(draft.finalRangeMax)}></span>
					</div>
					<div class="range-grid">
						<label>
							<span>Initial min</span>
							<input type="range" min="0" max="1" step="0.01" bind:value={draft.rangeMin} />
							<input type="number" min="0" max="1" step="0.01" value={draft.rangeMin} oninput={(event) => setNumeric("rangeMin", event.currentTarget.value)} />
						</label>
						<label>
							<span>Initial max</span>
							<input type="range" min="0" max="1" step="0.01" bind:value={draft.rangeMax} />
							<input type="number" min="0" max="1" step="0.01" value={draft.rangeMax} oninput={(event) => setNumeric("rangeMax", event.currentTarget.value)} />
						</label>
						<label>
							<span>Final min</span>
							<input type="range" min="0" max="1" step="0.01" bind:value={draft.finalRangeMin} />
							<input type="number" min="0" max="1" step="0.01" value={draft.finalRangeMin} oninput={(event) => setNumeric("finalRangeMin", event.currentTarget.value)} />
						</label>
						<label>
							<span>Final max</span>
							<input type="range" min="0" max="1" step="0.01" bind:value={draft.finalRangeMax} />
							<input type="number" min="0" max="1" step="0.01" value={draft.finalRangeMax} oninput={(event) => setNumeric("finalRangeMax", event.currentTarget.value)} />
						</label>
					</div>
				</div>

				<div class="editor-grid bottom">
					<label>
						<span>Ramp seconds</span>
						<input type="number" min="0" step="1" value={draft.rampTimeSeconds} oninput={(event) => setNumeric("rampTimeSeconds", event.currentTarget.value)} />
					</label>
					<label>
						<span>Hold seconds</span>
						<input type="number" min="-1" step="1" value={draft.holdSeconds} title="-1 holds indefinitely. 0 restores immediately." oninput={(event) => setNumeric("holdSeconds", event.currentTarget.value)} />
					</label>
					<label>
						<span>Restore</span>
						<select bind:value={draft.restore}>
							<option value="previous">Previous expression</option>
							<option value="idle">Idle</option>
							<option value="none">Do not restore</option>
						</select>
					</label>
					<label>
						<span>Priority</span>
						<input type="number" step="1" value={draft.priority} oninput={(event) => setNumeric("priority", event.currentTarget.value)} />
					</label>
				</div>

				<div class="actions">
					<button class="secondary" onclick={testDraft} disabled={expressionNames.length === 0}>{testing ? "Stop Test" : "Test"}</button>
					<button onclick={saveRules} disabled={saving}>{saving ? "Saving..." : "Save Rules"}</button>
				</div>
			{:else}
				<div class="empty editor-empty">
					<strong>Select or create a rule</strong>
					<span>Each rule maps a Clara state or action to an expression range over time.</span>
				</div>
			{/if}
		</section>
	</div>
</section>

<style>
	.avatar-panel {
		display: grid;
		grid-template-rows: auto auto 1fr;
		gap: 1rem;
		height: 100%;
		padding: 1rem;
		overflow: hidden;
		background:
			linear-gradient(120deg, rgba(76, 175, 80, 0.08), transparent 34%),
			#101210;
	}

	.avatar-header {
		display: flex;
		align-items: center;
		justify-content: space-between;
		gap: 1rem;
	}

	.eyebrow {
		display: block;
		color: #78d381;
		font-size: 0.72rem;
		text-transform: uppercase;
	}

	h2 {
		font-size: 1.4rem;
		letter-spacing: 0;
	}

	.status-strip {
		display: grid;
		gap: 0.15rem;
		min-width: 180px;
		padding: 0.55rem 0.7rem;
		border: 1px solid #29402c;
		border-radius: 7px;
		background: #121812;
	}

	.status-strip span,
	.status-strip small {
		color: var(--muted);
		font-size: 0.75rem;
	}

	.status-strip span::before {
		content: "";
		display: inline-block;
		width: 0.5rem;
		height: 0.5rem;
		margin-right: 0.4rem;
		border-radius: 999px;
		background: #78d381;
	}

	.status-strip span.offline::before {
		background: var(--error);
	}

	.banner {
		padding: 0.65rem 0.8rem;
		border: 1px solid #3f4b30;
		border-radius: 7px;
		background: #161c12;
		color: #d4e8bd;
	}

	.banner.error {
		border-color: #623030;
		background: #241414;
		color: #ffb4ad;
	}

	.rule-shell {
		display: grid;
		grid-template-columns: minmax(280px, 0.9fr) minmax(420px, 1.7fr);
		gap: 1rem;
		min-height: 0;
	}

	.rule-list,
	.editor {
		min-height: 0;
		border: 1px solid var(--border);
		border-radius: 7px;
		background: rgba(20, 20, 20, 0.88);
	}

	.rule-list {
		display: flex;
		flex-direction: column;
		gap: 0.55rem;
		padding: 0.75rem;
		overflow-y: auto;
	}

	.list-actions,
	.actions {
		display: flex;
		gap: 0.5rem;
	}

	button {
		min-height: 34px;
		border: 1px solid #315f36;
		border-radius: 7px;
		background: #1f3d23;
		color: #dff6df;
		cursor: pointer;
		font-family: monospace;
		padding: 0 0.75rem;
	}

	button.secondary {
		border-color: var(--border);
		background: #171b17;
		color: var(--text);
	}

	button:disabled {
		cursor: not-allowed;
		opacity: 0.45;
	}

	.rule-row {
		display: grid;
		grid-template-columns: 1fr auto;
		gap: 0.35rem;
		border: 1px solid transparent;
		border-radius: 7px;
		background: #111411;
	}

	.rule-row.active {
		border-color: #4caf50;
		background: #142016;
	}

	.rule-main {
		display: grid;
		gap: 0.2rem;
		min-height: 70px;
		border: none;
		background: transparent;
		color: var(--text);
		text-align: left;
	}

	.rule-main small,
	.rule-main em {
		color: var(--muted);
		font-size: 0.75rem;
		font-style: normal;
	}

	.rule-main .disabled {
		color: var(--muted);
		text-decoration: line-through;
	}

	.icon-button {
		width: 34px;
		align-self: stretch;
		border: none;
		background: transparent;
		color: var(--muted);
	}

	.editor {
		display: flex;
		flex-direction: column;
		gap: 1rem;
		padding: 1rem;
		overflow-y: auto;
	}

	.editor-grid {
		display: grid;
		grid-template-columns: repeat(2, minmax(0, 1fr));
		gap: 0.75rem;
	}

	.editor-grid.bottom {
		grid-template-columns: repeat(4, minmax(0, 1fr));
	}

	label {
		display: grid;
		gap: 0.35rem;
		color: var(--muted);
		font-size: 0.75rem;
		text-transform: uppercase;
	}

	.check-row {
		display: flex;
		align-items: center;
		gap: 0.5rem;
		min-height: 38px;
	}

	input,
	select {
		width: 100%;
		min-height: 36px;
		border: 1px solid var(--border);
		border-radius: 7px;
		background: #0f140f;
		color: var(--text);
		font-family: monospace;
		padding: 0 0.6rem;
	}

	input[type="range"] {
		min-height: 24px;
		padding: 0;
		accent-color: #78d381;
	}

	input[type="checkbox"] {
		width: 16px;
		min-height: 16px;
		accent-color: #78d381;
	}

	.field-hint {
		color: var(--muted);
		font-size: 0.72rem;
		line-height: 1.35;
		text-transform: none;
	}

	.expression-note {
		padding: 0.75rem;
		border-left: 3px solid #78d381;
		background: #121812;
		color: #cbd8cb;
		line-height: 1.45;
	}

	.intensity {
		display: grid;
		gap: 0.8rem;
		padding: 0.85rem;
		border: 1px solid #263226;
		border-radius: 7px;
		background: #111411;
	}

	.intensity-head {
		display: flex;
		align-items: center;
		justify-content: space-between;
		gap: 1rem;
		color: var(--muted);
	}

	.ramp-track {
		position: relative;
		height: 34px;
	}

	.ramp-track .line {
		position: absolute;
		top: 15px;
		right: 0;
		left: 0;
		height: 4px;
		border-radius: 999px;
		background: linear-gradient(90deg, #283828, #78d381);
	}

	.marker {
		position: absolute;
		top: 8px;
		width: 18px;
		height: 18px;
		border: 2px solid #0f140f;
		border-radius: 50%;
		transform: translateX(-50%);
	}

	.start-min,
	.start-max {
		background: #e8e3a0;
	}

	.final-min,
	.final-max {
		top: 18px;
		background: #78d381;
	}

	.range-grid {
		display: grid;
		grid-template-columns: repeat(2, minmax(0, 1fr));
		gap: 0.75rem;
	}

	.range-grid label {
		grid-template-columns: 86px 1fr 74px;
		align-items: center;
		text-transform: none;
	}

	.empty {
		display: grid;
		gap: 0.4rem;
		padding: 1rem;
		border: 1px dashed var(--border);
		border-radius: 7px;
		color: var(--muted);
	}

	.editor-empty {
		margin: auto;
		max-width: 420px;
	}

	@media (max-width: 900px) {
		.avatar-panel {
			overflow-y: auto;
		}

		.avatar-header,
		.intensity-head {
			align-items: stretch;
			flex-direction: column;
		}

		.rule-shell,
		.editor-grid,
		.editor-grid.bottom,
		.range-grid {
			grid-template-columns: 1fr;
		}

		.range-grid label {
			grid-template-columns: 1fr;
		}
	}
</style>

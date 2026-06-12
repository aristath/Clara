import {
	ActionIcon,
	Alert,
	Badge,
	Button,
	Card,
	Checkbox,
	Group,
	NumberInput,
	Select,
	SimpleGrid,
	Slider,
	Stack,
	Switch,
	Text,
	TextInput,
	Title,
	Tooltip,
} from "@mantine/core"
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query"
import { FilePlus2, Play, RefreshCw, Save, Square, Trash2, Wand2 } from "lucide-react"
import { useEffect, useMemo, useRef, useState } from "react"
import {
	AVATAR_RAMP_TICK_MS,
	avatarRuleValueAt,
	firstNonEmpty,
	isAbortError,
	type AvatarExpressionRule,
	type AvatarRuleFilter,
	type AvatarStatus,
	type AvatarValue,
} from "@clara/shared"
import { clara } from "../client"
import { ErrorPane, LoadingPane, errorMessage } from "../components/DataState"
import { queryKeys } from "../query-keys"

type NumericRuleKey =
	| "rangeMin"
	| "rangeMax"
	| "finalRangeMin"
	| "finalRangeMax"
	| "rampTimeSeconds"
	| "holdSeconds"
	| "priority"

export function Avatar() {
	const queryClient = useQueryClient()
	const [rules, setRules] = useState<AvatarExpressionRule[]>([])
	const [selectedId, setSelectedId] = useState("")
	const [draft, setDraft] = useState<AvatarExpressionRule | null>(null)
	const [status, setStatus] = useState<AvatarStatus | null>(null)
	const [notice, setNotice] = useState("")
	const [testing, setTesting] = useState(false)
	const testAbortRef = useRef<AbortController | null>(null)

	const expressionsQuery = useQuery({
		queryKey: queryKeys.avatar.expressions,
		queryFn: () => clara.avatar.expressions(),
		retry: false,
	})
	const rulesQuery = useQuery({
		queryKey: queryKeys.avatar.rules,
		queryFn: () => clara.avatar.rules(),
	})
	const optionsQuery = useQuery({
		queryKey: queryKeys.avatar.options,
		queryFn: () => clara.avatar.options(),
	})

	const expressions = useMemo(() => expressionsQuery.data?.expressions ?? {}, [expressionsQuery.data])
	const expressionNames = useMemo(() => Object.keys(expressions).sort(), [expressions])
	const options = optionsQuery.data ?? { triggers: [], tools: [], tasks: [] }
	const selectedTrigger = options.triggers.find((trigger) => trigger.eventType === draft?.eventType) ?? null
	const selectedToolDescription =
		options.tools.find((tool) => tool.name === draft?.filter.toolName)?.description ?? ""
	const expressionNote = draft ? (expressions[draft.expression] ?? "") : ""
	const selectedRule = rules.find((rule) => rule.id === selectedId) ?? null
	const dirty = Boolean(draft && selectedRule && JSON.stringify(draft) !== JSON.stringify(selectedRule))

	const saveMutation = useMutation({
		mutationFn: async () => {
			const nextRules = draft ? rules.map((rule) => (rule.id === draft.id ? normalizeDraft(draft) : rule)) : rules
			const result = await clara.avatar.saveRules(nextRules)
			return result.rules
		},
		onSuccess: async (savedRules) => {
			setRules(savedRules)
			const nextSelectedId =
				selectedId && savedRules.some((rule) => rule.id === selectedId) ? selectedId : (savedRules[0]?.id ?? "")
			setSelectedId(nextSelectedId)
			setDraft(savedRules.find((rule) => rule.id === nextSelectedId) ?? null)
			setNotice("Avatar rules saved.")
			await queryClient.invalidateQueries({ queryKey: queryKeys.avatar.rules })
		},
		onError: (error) => setNotice(errorMessage(error)),
	})

	// Reset the editable rule state when a fresh server snapshot arrives. Done during
	// render (not in an effect) per React's "adjusting state when data changes" guidance,
	// so it doesn't trigger a cascading post-commit re-render.
	const [appliedRulesData, setAppliedRulesData] = useState(rulesQuery.data)
	if (rulesQuery.data && rulesQuery.data !== appliedRulesData) {
		setAppliedRulesData(rulesQuery.data)
		const loadedRules = rulesQuery.data.rules ?? []
		setRules(loadedRules)
		const nextSelectedId =
			selectedId && loadedRules.some((rule) => rule.id === selectedId) ? selectedId : (loadedRules[0]?.id ?? "")
		setSelectedId(nextSelectedId)
		setDraft(loadedRules.find((rule) => rule.id === nextSelectedId) ?? null)
	}

	const [appliedExpressionsData, setAppliedExpressionsData] = useState(expressionsQuery.data)
	if (expressionsQuery.data !== appliedExpressionsData) {
		setAppliedExpressionsData(expressionsQuery.data)
		if (expressionsQuery.data?.status !== undefined) setStatus(expressionsQuery.data.status)
		if (expressionsQuery.data && !expressionsQuery.data.ok) {
			setNotice(expressionsQuery.data.error ?? "Avatar kiosk is unavailable.")
		}
	}

	useEffect(() => () => testAbortRef.current?.abort(), [])

	if (rulesQuery.isLoading || optionsQuery.isLoading) return <LoadingPane label="Loading avatar rules" />
	if (rulesQuery.isError) return <ErrorPane error={rulesQuery.error} onRetry={() => void rulesQuery.refetch()} />
	if (optionsQuery.isError)
		return <ErrorPane error={optionsQuery.error} onRetry={() => void optionsQuery.refetch()} />

	function refresh() {
		setNotice("")
		void expressionsQuery.refetch()
		void rulesQuery.refetch()
		void optionsQuery.refetch()
	}

	function selectRule(id: string) {
		if (id === selectedId) return
		if (dirty && draft && !confirm(`Discard unsaved changes to "${draft.name}"?`)) return
		const rule = rules.find((item) => item.id === id) ?? null
		setSelectedId(id)
		setDraft(rule ? cloneRule(rule) : null)
	}

	function addRule(preset?: Partial<AvatarExpressionRule>) {
		const trigger =
			options.triggers.find((item) => item.eventType === preset?.eventType) ??
			options.triggers.find((item) => item.eventType === "llm.request.started") ??
			options.triggers[0]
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
		setRules((current) => [...current, next])
		setSelectedId(next.id)
		setDraft(next)
		setNotice("")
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
		setRules((current) => [...current, ...added])
		setSelectedId(added[0]?.id ?? "")
		setDraft(added[0] ?? null)
		setNotice("")
	}

	function deleteRule(id: string) {
		const nextRules = rules.filter((rule) => rule.id !== id)
		setRules(nextRules)
		if (selectedId === id) {
			const next = nextRules[0] ?? null
			setSelectedId(next?.id ?? "")
			setDraft(next ? cloneRule(next) : null)
		}
	}

	function updateDraft(patch: Partial<AvatarExpressionRule>) {
		setDraft((current) => (current ? { ...current, ...patch } : current))
	}

	function updateFilter(patch: Partial<AvatarRuleFilter>) {
		setDraft((current) => (current ? { ...current, filter: { ...current.filter, ...patch } } : current))
	}

	function onTriggerChange(eventType: string | null) {
		if (!draft || !eventType) return
		const trigger = options.triggers.find((item) => item.eventType === eventType)
		updateDraft({
			eventType,
			name: firstNonEmpty(draft.name, trigger?.label) ?? "Avatar rule",
			filter: { ...(trigger?.defaultFilter ?? {}) },
		})
	}

	function setNumeric(key: NumericRuleKey, value: string | number) {
		const parsed = Number(value)
		updateDraft({ [key]: Number.isFinite(parsed) ? parsed : 0 })
	}

	async function testDraft() {
		if (!draft) return
		if (testing) {
			cancelTest()
			return
		}
		const rule = normalizeDraft(draft)
		setDraft(rule)
		const controller = new AbortController()
		testAbortRef.current = controller
		setTesting(true)
		setNotice("")
		try {
			const sampleTimes = rampSampleTimes(rule)
			for (let index = 0; index < sampleTimes.length; index += 1) {
				const elapsedMs = sampleTimes[index]
				const value = avatarRuleValueAt(rule, elapsedMs)
				const result = await clara.avatar.test(rule.expression, value, controller.signal)
				setStatus(result.status ?? null)
				setNotice(rampPreviewNotice(rule, elapsedMs, value))
				const nextElapsedMs = sampleTimes[index + 1]
				if (nextElapsedMs !== undefined) await sleep(nextElapsedMs - elapsedMs, controller.signal)
			}
			setNotice(rule.rampTimeSeconds > 0 ? "Ramp preview complete." : "Preview sent.")
		} catch (error) {
			if (!isAbortError(error)) setNotice(errorMessage(error))
		} finally {
			if (testAbortRef.current === controller) {
				testAbortRef.current = null
				setTesting(false)
			}
		}
	}

	function cancelTest() {
		testAbortRef.current?.abort()
		testAbortRef.current = null
		setTesting(false)
		setNotice("Ramp preview stopped.")
	}

	return (
		<Stack gap="md" className="avatar-workbench">
			<Group justify="space-between" align="flex-start">
				<div>
					<Title order={1}>Avatar</Title>
					<Text c="dimmed" size="sm">
						Map Clara runtime events to expression ranges
					</Text>
				</div>
				<Group gap="xs">
					<StatusPill status={status} />
					<Tooltip label="Refresh avatar state">
						<ActionIcon aria-label="Refresh avatar state" onClick={refresh} variant="light">
							<RefreshCw size={16} />
						</ActionIcon>
					</Tooltip>
				</Group>
			</Group>

			{notice ? (
				<Alert
					color={
						notice.toLowerCase().includes("failed") || notice.toLowerCase().includes("unavailable")
							? "red"
							: "teal"
					}
					variant="light"
				>
					{notice}
				</Alert>
			) : null}

			<div className="avatar-layout">
				<Card className="panel avatar-list-panel">
					<Group gap="xs" mb="sm">
						<Button
							leftSection={<FilePlus2 size={15} />}
							onClick={() => addRule()}
							variant="light"
							size="xs"
						>
							New
						</Button>
						<Button leftSection={<Wand2 size={15} />} onClick={addSubtlePreset} variant="subtle" size="xs">
							Preset
						</Button>
					</Group>
					<Stack gap="xs">
						{rules.map((rule) => (
							<div
								className={rule.id === selectedId ? "avatar-rule-row active" : "avatar-rule-row"}
								key={rule.id}
							>
								<button
									className="avatar-rule-button"
									type="button"
									onClick={() => selectRule(rule.id)}
								>
									<Group justify="space-between" align="flex-start" wrap="nowrap">
										<div className="min-w-0">
											<Text
												size="sm"
												fw={800}
												lineClamp={1}
												c={rule.enabled ? undefined : "dimmed"}
											>
												{rule.name}
											</Text>
											<Text size="xs" c="dimmed" lineClamp={1}>
												{triggerLabel(rule.eventType, options.triggers)} ·{" "}
												{ruleFilterLabel(rule)}
											</Text>
											<Text size="xs" c="dimmed" lineClamp={1}>
												{rule.expression} {rangeSummary(rule)}
											</Text>
										</div>
										<Badge size="xs" variant="light" color={rule.enabled ? "teal" : "gray"}>
											{rule.enabled ? "on" : "off"}
										</Badge>
									</Group>
								</button>
								<Tooltip label="Delete rule">
									<ActionIcon
										aria-label="Delete rule"
										onClick={() => deleteRule(rule.id)}
										variant="subtle"
										color="red"
									>
										<Trash2 size={15} />
									</ActionIcon>
								</Tooltip>
							</div>
						))}
						{rules.length === 0 ? (
							<div className="empty-state compact">
								<Text fw={800}>No rules yet</Text>
								<Text c="dimmed" size="sm">
									Add a rule or start from the preset.
								</Text>
							</div>
						) : null}
					</Stack>
				</Card>

				<Card className="panel avatar-editor-panel">
					{draft ? (
						<Stack gap="md" className="avatar-editor-scroll">
							<Group justify="space-between" align="center">
								<div>
									<Title order={2}>{draft.name || "Avatar rule"}</Title>
									<Text c="dimmed" size="xs">
										{draft.id}
									</Text>
								</div>
								<Group gap="xs">
									{dirty ? (
										<Badge color="orange" variant="light">
											unsaved
										</Badge>
									) : null}
									<Switch
										checked={draft.enabled}
										onChange={(event) => updateDraft({ enabled: event.currentTarget.checked })}
										label="Enabled"
									/>
								</Group>
							</Group>

							<SimpleGrid cols={{ base: 1, md: 2 }} spacing="md">
								<TextInput
									label="Name"
									value={draft.name}
									onChange={(event) => updateDraft({ name: event.currentTarget.value })}
								/>
								<Select
									label="When Clara"
									value={draft.eventType}
									onChange={onTriggerChange}
									data={options.triggers.map((trigger) => ({
										value: trigger.eventType,
										label: `${trigger.category} - ${trigger.label}`,
									}))}
								/>
								{selectedTrigger ? (
									<FilterEditor
										draft={draft}
										selectedTrigger={selectedTrigger}
										options={options}
										selectedToolDescription={selectedToolDescription}
										updateFilter={updateFilter}
									/>
								) : null}
								<Select
									label="Expression"
									value={draft.expression}
									onChange={(value) => updateDraft({ expression: value ?? draft.expression })}
									data={expressionNames.length > 0 ? expressionNames : [draft.expression]}
								/>
							</SimpleGrid>

							{expressionNote ? (
								<Alert color="teal" variant="light">
									{expressionNote}
								</Alert>
							) : null}

							<div className="avatar-intensity-box">
								<Group justify="space-between" mb="xs">
									<Text size="xs" fw={800} c="dimmed" tt="uppercase">
										Intensity Range
									</Text>
									<Badge variant="light">{rangeSummary(draft)}</Badge>
								</Group>
								<div className="avatar-ramp-track" aria-hidden="true">
									<span className="line" />
									<span className="marker start" style={{ left: markerLeft(draft.rangeMin) }} />
									<span className="marker start" style={{ left: markerLeft(draft.rangeMax) }} />
									<span className="marker final" style={{ left: markerLeft(draft.finalRangeMin) }} />
									<span className="marker final" style={{ left: markerLeft(draft.finalRangeMax) }} />
								</div>
								<SimpleGrid cols={{ base: 1, md: 2 }} spacing="md">
									<RangeInput
										label="Initial min"
										value={draft.rangeMin}
										onChange={(value) => setNumeric("rangeMin", value)}
									/>
									<RangeInput
										label="Initial max"
										value={draft.rangeMax}
										onChange={(value) => setNumeric("rangeMax", value)}
									/>
									<RangeInput
										label="Final min"
										value={draft.finalRangeMin}
										onChange={(value) => setNumeric("finalRangeMin", value)}
									/>
									<RangeInput
										label="Final max"
										value={draft.finalRangeMax}
										onChange={(value) => setNumeric("finalRangeMax", value)}
									/>
								</SimpleGrid>
							</div>

							<SimpleGrid cols={{ base: 1, sm: 2, lg: 4 }} spacing="md">
								<NumberInput
									label="Ramp seconds"
									min={0}
									step={1}
									value={draft.rampTimeSeconds}
									onChange={(value) => setNumeric("rampTimeSeconds", value)}
								/>
								<NumberInput
									label="Hold seconds"
									min={-1}
									step={1}
									value={draft.holdSeconds}
									onChange={(value) => setNumeric("holdSeconds", value)}
								/>
								<Select
									label="Restore"
									value={draft.restore}
									onChange={(value) => updateDraft({ restore: value ?? "previous" })}
									data={[
										{ value: "previous", label: "Previous expression" },
										{ value: "idle", label: "Idle" },
										{ value: "none", label: "Do not restore" },
									]}
								/>
								<NumberInput
									label="Priority"
									step={1}
									value={draft.priority}
									onChange={(value) => setNumeric("priority", value)}
								/>
							</SimpleGrid>

							<Group justify="space-between">
								<Button
									leftSection={testing ? <Square size={15} /> : <Play size={15} />}
									onClick={() => void testDraft()}
									disabled={expressionNames.length === 0 && !draft.expression}
									variant="light"
									color={testing ? "red" : "teal"}
								>
									{testing ? "Stop Test" : "Test"}
								</Button>
								<Button
									leftSection={<Save size={15} />}
									onClick={() => saveMutation.mutate()}
									loading={saveMutation.isPending}
								>
									Save Rules
								</Button>
							</Group>
						</Stack>
					) : (
						<div className="empty-state">
							<Text fw={800}>Select or create a rule</Text>
							<Text c="dimmed" size="sm">
								Each rule maps a Clara state or action to an expression range over time.
							</Text>
						</div>
					)}
				</Card>
			</div>
		</Stack>
	)
}

function FilterEditor({
	draft,
	selectedTrigger,
	options,
	selectedToolDescription,
	updateFilter,
}: {
	draft: AvatarExpressionRule
	selectedTrigger: { filterKind?: string }
	options: { tools: { name: string; description: string }[]; tasks: { id: string; name: string }[] }
	selectedToolDescription: string
	updateFilter: (patch: Partial<AvatarRuleFilter>) => void
}) {
	if (selectedTrigger.filterKind === "tool") {
		const data = [
			{ value: "", label: "Any tool" },
			...(draft.filter.toolName && !options.tools.some((tool) => tool.name === draft.filter.toolName)
				? [{ value: draft.filter.toolName, label: draft.filter.toolName }]
				: []),
			...options.tools.map((tool) => ({ value: tool.name, label: tool.name })),
		]
		return (
			<Select
				label="Tool action"
				value={draft.filter.toolName ?? ""}
				onChange={(value) => updateFilter({ toolName: firstNonEmpty(value) })}
				data={data}
				description={selectedToolDescription || undefined}
			/>
		)
	}
	if (selectedTrigger.filterKind === "task") {
		return (
			<Select
				label="Task"
				value={draft.filter.taskId ?? ""}
				onChange={(value) => updateFilter({ taskId: firstNonEmpty(value) })}
				data={[
					{ value: "", label: "Any task" },
					...options.tasks.map((task) => ({ value: task.id, label: task.name })),
				]}
			/>
		)
	}
	if (selectedTrigger.filterKind === "step") {
		return (
			<TextInput
				label="Step id"
				value={draft.filter.stepId ?? ""}
				onChange={(event) => updateFilter({ stepId: event.currentTarget.value || undefined })}
			/>
		)
	}
	if (selectedTrigger.filterKind === "channel") {
		return (
			<Select
				label="Output channel"
				value={draft.filter.channel ?? "content"}
				onChange={(value) => updateFilter({ channel: value ?? "content" })}
				data={[
					{ value: "content", label: "Answer" },
					{ value: "reasoning", label: "Reasoning" },
				]}
			/>
		)
	}
	if (selectedTrigger.filterKind === "error") {
		return (
			<Checkbox
				label="Error only"
				checked={draft.filter.errorOnly === true}
				onChange={(event) => updateFilter({ errorOnly: event.currentTarget.checked })}
			/>
		)
	}
	return null
}

function RangeInput({ label, value, onChange }: { label: string; value: number; onChange: (value: number) => void }) {
	return (
		<div className="avatar-range-control">
			<Text size="xs" c="dimmed" fw={800}>
				{label}
			</Text>
			<Slider min={0} max={1} step={0.01} value={value} onChange={onChange} label={(next) => next.toFixed(2)} />
			<NumberInput min={0} max={1} step={0.01} value={value} onChange={(next) => onChange(Number(next) || 0)} />
		</div>
	)
}

function StatusPill({ status }: { status: AvatarStatus | null }) {
	return (
		<div className="avatar-status-pill">
			<span className={status ? "online" : "offline"} />
			<div>
				<Text size="xs" c="dimmed">
					{status ? "connected" : "offline"}
				</Text>
				<Text size="sm" fw={800}>
					{status?.expression ?? "unknown"}
				</Text>
				<Text size="xs" c="dimmed">
					{status ? JSON.stringify(status.value) : "no live status"}
				</Text>
			</div>
		</div>
	)
}

function normalizeDraft(rule: AvatarExpressionRule): AvatarExpressionRule {
	const rangeMin = clamp01(rule.rangeMin)
	const rangeMax = clamp01(rule.rangeMax)
	const finalRangeMin = clamp01(rule.finalRangeMin)
	const finalRangeMax = clamp01(rule.finalRangeMax)
	return {
		...rule,
		name: rule.name.trim() || "Avatar rule",
		expression: rule.expression || "thinking",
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

function rampSampleTimes(rule: AvatarExpressionRule): number[] {
	const durationMs = Math.max(0, rule.rampTimeSeconds * 1000)
	if (durationMs <= 0) return [0]
	const times = []
	for (let elapsedMs = 0; elapsedMs < durationMs; elapsedMs += AVATAR_RAMP_TICK_MS) times.push(elapsedMs)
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
		signal.addEventListener(
			"abort",
			() => {
				window.clearTimeout(timeout)
				reject(new DOMException("Ramp preview stopped.", "AbortError"))
			},
			{ once: true },
		)
	})
}

function clientId(prefix = "id"): string {
	const cryptoLike = globalThis.crypto
	if (typeof cryptoLike?.randomUUID === "function") return `${prefix}-${cryptoLike.randomUUID()}`
	return `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`
}

function cloneRule(rule: AvatarExpressionRule): AvatarExpressionRule {
	return { ...rule, filter: { ...rule.filter } }
}

function normalizedHoldSeconds(value: number): number {
	const parsed = Number(value)
	if (!Number.isFinite(parsed)) return 0
	return parsed === -1 ? -1 : Math.max(0, parsed)
}

function clamp01(value: number): number {
	return Math.max(0, Math.min(1, Number(value) || 0))
}

function fixed(value: number): string {
	return clamp01(value).toFixed(2)
}

function markerLeft(value: number): string {
	return `${clamp01(value) * 100}%`
}

function rangeSummary(rule: AvatarExpressionRule): string {
	const start =
		rule.rangeMin === rule.rangeMax ? fixed(rule.rangeMin) : `${fixed(rule.rangeMin)}-${fixed(rule.rangeMax)}`
	const end =
		rule.finalRangeMin === rule.finalRangeMax
			? fixed(rule.finalRangeMin)
			: `${fixed(rule.finalRangeMin)}-${fixed(rule.finalRangeMax)}`
	return rule.rampTimeSeconds > 0 ? `${start} -> ${end} / ${rule.rampTimeSeconds}s` : start
}

function triggerLabel(eventType: string, triggers: { eventType: string; label: string }[]): string {
	return triggers.find((trigger) => trigger.eventType === eventType)?.label ?? eventType
}

function ruleFilterLabel(rule: AvatarExpressionRule): string {
	if (rule.filter.toolName) return rule.filter.toolName
	if (rule.filter.taskId) return rule.filter.taskId
	if (rule.filter.stepId) return rule.filter.stepId
	if (rule.filter.channel) return rule.filter.channel
	if (rule.filter.errorOnly) return "error only"
	return "all"
}

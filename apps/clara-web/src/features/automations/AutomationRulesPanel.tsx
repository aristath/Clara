import type {
	AutomationAction,
	AutomationActionInput,
	AutomationAuthority,
	AutomationRule,
	AutomationRuleInput,
	AutomationRun,
	AutomationTrigger,
} from "@clara/shared"
import {
	ActionIcon,
	Badge,
	Button,
	Checkbox,
	Divider,
	Group,
	Modal,
	NumberInput,
	Select,
	Stack,
	Text,
	Textarea,
	TextInput,
	Title,
	Tooltip,
} from "@mantine/core"
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query"
import { Archive, ArchiveRestore, History, Pencil, Plus } from "lucide-react"
import { useMemo, useState } from "react"
import { clara } from "../../client"
import { formatDateTime } from "../../format"
import { queryKeys } from "../../query-keys"
import "./automations.css"

type ArchiveFilter = "active" | "archived" | "all"
type TriggerKind = AutomationTrigger["kind"]
type ActionKind = AutomationActionInput["kind"]

interface EditorState {
	id: string | null
	revision: number | null
	name: string
	enabled: boolean
	authority: AutomationAuthority
	deviceId: string | null
	trigger: AutomationTrigger
	recurrenceJson: string
	actionKind: ActionKind
	action: Exclude<AutomationActionInput, { kind: "phone_command" }>
	phoneCommand: string
	cooldownMinutes: number
	retentionDays: number
}

const AUTHORITIES: { value: AutomationAuthority; label: string }[] = [
	{ value: "observation", label: "Observe only" },
	{ value: "recommendation", label: "Recommend" },
	{ value: "preparation", label: "Prepare" },
	{ value: "confirmation", label: "Ask before acting" },
	{ value: "execution", label: "Execute when authorized" },
]

const TRIGGERS: { value: TriggerKind; label: string }[] = [
	{ value: "time", label: "Time" },
	{ value: "calendar", label: "Calendar" },
	{ value: "todo", label: "Todo" },
	{ value: "notification", label: "Phone notification" },
	{ value: "location", label: "Location" },
	{ value: "activity", label: "Activity" },
	{ value: "charging", label: "Charging" },
	{ value: "connectivity", label: "Connectivity" },
	{ value: "health", label: "Health Connect" },
	{ value: "clara", label: "Clara event" },
]

const PHONE_TRIGGER_KINDS = new Set<TriggerKind>([
	"notification",
	"location",
	"activity",
	"charging",
	"connectivity",
	"health",
])

export function AutomationRulesPanel() {
	const queryClient = useQueryClient()
	const [archiveFilter, setArchiveFilter] = useState<ArchiveFilter>("active")
	const [editor, setEditor] = useState<EditorState | null>(null)
	const [notice, setNotice] = useState("")
	const rulesQuery = useQuery({
		queryKey: queryKeys.automations.list(archiveFilter),
		queryFn: () => clara.automations.list({ archived: archiveFilter }),
	})
	const devicesQuery = useQuery({ queryKey: queryKeys.pipe.devices, queryFn: () => clara.pipe.devices() })
	const devices = (devicesQuery.data?.devices ?? []).filter((device) => !device.revoked)

	async function refresh() {
		await queryClient.invalidateQueries({ queryKey: queryKeys.automations.all })
	}

	const saveMutation = useMutation({
		mutationFn: (state: EditorState) => {
			const input = editorStateToInput(state)
			return state.id && state.revision
				? clara.automations.update(state.id, state.revision, input)
				: clara.automations.create(input)
		},
		onSuccess: async () => {
			setEditor(null)
			setNotice("Automation saved")
			await refresh()
		},
		onError: (error) => setNotice(errorText(error)),
	})

	const archiveMutation = useMutation({
		mutationFn: (rule: AutomationRule) =>
			rule.archived_at === null
				? clara.automations.archive(rule.id, rule.revision)
				: clara.automations.restore(rule.id, rule.revision),
		onSuccess: async () => {
			setNotice("Automation updated")
			await refresh()
		},
		onError: (error) => setNotice(errorText(error)),
	})

	const toggleMutation = useMutation({
		mutationFn: (rule: AutomationRule) =>
			clara.automations.update(rule.id, rule.revision, { enabled: !rule.enabled }),
		onSuccess: refresh,
		onError: (error) => setNotice(errorText(error)),
	})

	return (
		<section className="automation-rules" aria-labelledby="automation-rules-title">
			<Group justify="space-between" align="flex-start" gap="sm">
				<div>
					<Title order={2} id="automation-rules-title">
						Rules
					</Title>
					<Text size="sm" c="dimmed">
						Every rule states when it applies, what it may do, and how much authority it has.
					</Text>
				</div>
				<Button leftSection={<Plus size={16} />} variant="subtle" onClick={() => setEditor(newEditor())}>
					New rule
				</Button>
			</Group>

			<Group gap="xs" mt="sm" role="group" aria-label="Automation archive filter">
				{(["active", "archived", "all"] as const).map((value) => (
					<Button
						key={value}
						size="compact-sm"
						variant={archiveFilter === value ? "light" : "subtle"}
						onClick={() => setArchiveFilter(value)}
					>
						{value[0].toUpperCase() + value.slice(1)}
					</Button>
				))}
			</Group>

			{notice ? (
				<Text
					size="sm"
					c={notice === "Automation saved" || notice === "Automation updated" ? "dimmed" : "red"}
					mt="xs"
				>
					{notice}
				</Text>
			) : null}

			<div className="automation-rule-list" aria-live="polite">
				{rulesQuery.isLoading ? <Text c="dimmed">Loading rules…</Text> : null}
				{rulesQuery.isError ? <Text c="red">{errorText(rulesQuery.error)}</Text> : null}
				{rulesQuery.data?.automations.length === 0 ? (
					<Text c="dimmed">No {archiveFilter === "all" ? "" : `${archiveFilter} `}rules.</Text>
				) : null}
				{rulesQuery.data?.automations.map((rule) => (
					<AutomationRuleRow
						key={rule.id}
						rule={rule}
						busy={archiveMutation.isPending || toggleMutation.isPending}
						onEdit={() => setEditor(editorFromRule(rule))}
						onArchive={() => archiveMutation.mutate(rule)}
						onToggle={() => toggleMutation.mutate(rule)}
					/>
				))}
			</div>

			<Modal
				opened={editor !== null}
				onClose={() => setEditor(null)}
				title={editor?.id ? "Edit automation" : "New automation"}
				size="lg"
				centered
			>
				{editor ? (
					<AutomationEditor
						state={editor}
						devices={devices.map((device) => ({ value: String(device.id), label: device.label }))}
						busy={saveMutation.isPending}
						onChange={setEditor}
						onCancel={() => setEditor(null)}
						onSave={() => saveMutation.mutate(editor)}
					/>
				) : null}
			</Modal>
		</section>
	)
}

function AutomationRuleRow({
	rule,
	busy,
	onEdit,
	onArchive,
	onToggle,
}: {
	rule: AutomationRule
	busy: boolean
	onEdit: () => void
	onArchive: () => void
	onToggle: () => void
}) {
	const [historyOpen, setHistoryOpen] = useState(false)
	return (
		<div className="automation-rule-row">
			<Checkbox
				checked={rule.enabled}
				disabled={busy || rule.archived_at !== null}
				onChange={onToggle}
				aria-label={`${rule.enabled ? "Disable" : "Enable"} ${rule.name}`}
			/>
			<button type="button" className="automation-rule-main" onClick={onEdit}>
				<span className="automation-rule-name">{rule.name}</span>
				<span className="automation-rule-summary">{automationSummary(rule)}</span>
				{rule.device_scoped && !rule.device_available ? (
					<span className="automation-rule-warning">Paired phone is no longer available</span>
				) : null}
			</button>
			<Badge size="sm" variant="light" color={authorityColor(rule.authority)}>
				{authorityLabel(rule.authority)}
			</Badge>
			<Tooltip label="Run history">
				<ActionIcon
					variant="subtle"
					aria-label={`Run history for ${rule.name}`}
					onClick={() => setHistoryOpen((v) => !v)}
				>
					<History size={17} />
				</ActionIcon>
			</Tooltip>
			<Tooltip label="Edit">
				<ActionIcon variant="subtle" aria-label={`Edit ${rule.name}`} onClick={onEdit}>
					<Pencil size={17} />
				</ActionIcon>
			</Tooltip>
			<Tooltip label={rule.archived_at === null ? "Archive" : "Restore"}>
				<ActionIcon
					variant="subtle"
					aria-label={`${rule.archived_at === null ? "Archive" : "Restore"} ${rule.name}`}
					disabled={busy}
					onClick={onArchive}
				>
					{rule.archived_at === null ? <Archive size={17} /> : <ArchiveRestore size={17} />}
				</ActionIcon>
			</Tooltip>
			{historyOpen ? <AutomationHistory rule={rule} /> : null}
		</div>
	)
}

function AutomationHistory({ rule }: { rule: AutomationRule }) {
	const queryClient = useQueryClient()
	const [notice, setNotice] = useState("")
	const query = useQuery({
		queryKey: queryKeys.automations.history(rule.id),
		queryFn: () => clara.automations.history(rule.id),
	})
	const decision = useMutation({
		mutationFn: ({ run, action }: { run: AutomationRun; action: "approve" | "deny" | "cancel" }) => {
			if (action === "approve") return clara.automations.approveRun(run.id)
			if (action === "deny") return clara.automations.denyRun(run.id)
			return clara.automations.cancelRun(run.id)
		},
		onSuccess: async (run, variables) => {
			setNotice(
				run.status === "failed"
					? run.error?.trim()
						? run.error
						: "Automation failed"
					: variables.action === "approve"
						? "Automation approved"
						: variables.action === "deny"
							? "Automation denied"
							: "Automation cancelled",
			)
			await queryClient.invalidateQueries({ queryKey: queryKeys.automations.history(rule.id) })
		},
		onError: (error) => setNotice(errorText(error)),
	})
	return (
		<div className="automation-history">
			{query.isLoading ? (
				<Text size="sm" c="dimmed">
					Loading history…
				</Text>
			) : null}
			{query.isError ? (
				<Text size="sm" c="red">
					{errorText(query.error)}
				</Text>
			) : null}
			{query.data?.runs.length === 0 ? (
				<Text size="sm" c="dimmed">
					This rule has not run yet.
				</Text>
			) : null}
			{notice ? (
				<Text size="sm" c={notice.includes("failed") ? "red" : "dimmed"} role="status">
					{notice}
				</Text>
			) : null}
			{query.data?.runs.map((run) => (
				<div key={run.id} className="automation-history-row">
					<div className="automation-history-meta">
						<span>{formatDateTime(run.created_at)}</span>
						<span>{run.status.replaceAll("_", " ")}</span>
					</div>
					{runPreview(run) ? <span className="automation-history-preview">{runPreview(run)}</span> : null}
					{run.error ? <span className="automation-rule-warning">{run.error}</span> : null}
					{run.status === "prepared" || run.status === "pending_confirmation" ? (
						<div className="automation-history-actions">
							<Button
								size="compact-xs"
								variant="subtle"
								disabled={decision.isPending}
								onClick={() => decision.mutate({ run, action: "approve" })}
							>
								Approve
							</Button>
							<Button
								size="compact-xs"
								variant="subtle"
								color="red"
								disabled={decision.isPending}
								onClick={() => decision.mutate({ run, action: "deny" })}
							>
								Deny
							</Button>
						</div>
					) : run.status === "pending_execution" ? (
						<Button
							size="compact-xs"
							variant="subtle"
							color="red"
							disabled={decision.isPending}
							onClick={() => decision.mutate({ run, action: "cancel" })}
						>
							Cancel
						</Button>
					) : null}
				</div>
			))}
		</div>
	)
}

function runPreview(run: AutomationRun): string {
	const preview = run.result?.preview
	if (!preview || typeof preview !== "object" || Array.isArray(preview)) return ""
	const value = preview as Record<string, unknown>
	if (value.kind === "notify") return [value.title, value.body].filter(isText).join(": ")
	if (value.kind === "todo_create") return isText(value.title) ? `Create todo “${value.title}”` : "Create todo"
	if (value.kind === "ask_clara") return isText(value.prompt) ? `Ask Clara: ${value.prompt}` : "Ask Clara"
	if (value.kind === "phone_command") {
		return isText(value.commandKind) ? `Run ${value.commandKind.replaceAll("_", " ")} on the phone` : "Phone action"
	}
	return ""
}

function isText(value: unknown): value is string {
	return typeof value === "string" && value.length > 0
}

function AutomationEditor({
	state,
	devices,
	busy,
	onChange,
	onCancel,
	onSave,
}: {
	state: EditorState
	devices: { value: string; label: string }[]
	busy: boolean
	onChange: (state: EditorState) => void
	onCancel: () => void
	onSave: () => void
}) {
	const needsPhone = PHONE_TRIGGER_KINDS.has(state.trigger.kind) || actionKind(state) === "phone_command"
	const actionOptions = useMemo(() => actionOptionsForAuthority(state.authority), [state.authority])
	function patch(value: Partial<EditorState>) {
		onChange({ ...state, ...value })
	}
	function setAuthority(authority: AutomationAuthority) {
		const options = actionOptionsForAuthority(authority)
		const currentKind = actionKind(state)
		if (options.some((option) => option.value === currentKind)) patch({ authority })
		else if (options[0].value === "phone_command")
			patch({ authority, actionKind: "phone_command", phoneCommand: defaultPhoneCommand() })
		else patch({ authority, actionKind: options[0].value, action: newAction(options[0].value), phoneCommand: "" })
	}
	function setActionKind(kind: ActionKind) {
		if (kind === "phone_command") patch({ actionKind: kind, phoneCommand: defaultPhoneCommand() })
		else patch({ actionKind: kind, action: newAction(kind), phoneCommand: "" })
	}

	return (
		<Stack gap="md">
			<TextInput
				label="Name"
				required
				value={state.name}
				onChange={(event) => patch({ name: event.currentTarget.value })}
			/>
			<Group grow align="flex-start">
				<Select
					label="Authority"
					data={AUTHORITIES}
					value={state.authority}
					onChange={(value) => value && setAuthority(value)}
				/>
				<Checkbox
					mt={30}
					label="Enabled"
					checked={state.enabled}
					onChange={(event) => patch({ enabled: event.currentTarget.checked })}
				/>
			</Group>
			<Text size="sm" c="dimmed">
				{authorityExplanation(state.authority)}
			</Text>

			<Divider label="When" labelPosition="left" />
			<Select
				label="Trigger"
				data={TRIGGERS}
				value={state.trigger.kind}
				onChange={(value) => value && patch({ trigger: newTrigger(value), recurrenceJson: "" })}
			/>
			<TriggerFields
				trigger={state.trigger}
				recurrenceJson={state.recurrenceJson}
				onChange={(trigger) => patch({ trigger })}
				onRecurrenceChange={(recurrenceJson) => patch({ recurrenceJson })}
			/>

			<Divider label="Then" labelPosition="left" />
			<Select
				label="Action"
				data={actionOptions}
				value={actionKind(state)}
				onChange={(value) => value && setActionKind(value)}
			/>
			<ActionFields state={state} onChange={patch} />

			{needsPhone ? (
				<Select
					label="Phone"
					required
					placeholder={devices.length ? "Choose a paired phone" : "No paired phone available"}
					data={devices}
					value={state.deviceId}
					onChange={(value) => patch({ deviceId: value })}
				/>
			) : null}

			<Group grow align="flex-start">
				<NumberInput
					label="Cooldown (minutes)"
					min={0}
					max={43_200}
					value={state.cooldownMinutes}
					onChange={(value) => patch({ cooldownMinutes: numeric(value, 0) })}
				/>
				<NumberInput
					label="History retention (days)"
					min={1}
					max={3_650}
					value={state.retentionDays}
					onChange={(value) => patch({ retentionDays: numeric(value, 90) })}
				/>
			</Group>
			<Group justify="flex-end">
				<Button variant="subtle" onClick={onCancel}>
					Cancel
				</Button>
				<Button loading={busy} onClick={onSave}>
					Save rule
				</Button>
			</Group>
		</Stack>
	)
}

function TriggerFields({
	trigger,
	recurrenceJson,
	onChange,
	onRecurrenceChange,
}: {
	trigger: AutomationTrigger
	recurrenceJson: string
	onChange: (trigger: AutomationTrigger) => void
	onRecurrenceChange: (value: string) => void
}) {
	const update = (patch: Record<string, unknown>) => onChange({ ...trigger, ...patch })
	if (trigger.kind === "time") {
		return (
			<Stack gap="sm">
				<Group grow align="flex-start">
					<TextInput
						type="date"
						label="Date"
						required
						value={dateValue(trigger.at)}
						onChange={(event) => update({ at: { ...trigger.at, ...parseDate(event.currentTarget.value) } })}
					/>
					<TextInput
						type="time"
						label="Time"
						value={timeValue(trigger.at)}
						onChange={(event) => update({ at: { ...trigger.at, ...parseTime(event.currentTarget.value) } })}
					/>
				</Group>
				<TextInput
					label="Time zone"
					required
					value={trigger.at.timeZone}
					onChange={(event) => update({ at: { ...trigger.at, timeZone: event.currentTarget.value } })}
				/>
				<Textarea
					label="Recurrence (JSCalendar JSON, optional)"
					autosize
					minRows={2}
					value={recurrenceJson}
					onChange={(event) => onRecurrenceChange(event.currentTarget.value)}
				/>
			</Stack>
		)
	}
	if (trigger.kind === "calendar")
		return (
			<EventTriggerFields
				kind="calendar"
				event={trigger.event}
				minutesBefore={trigger.minutesBefore}
				query={trigger.query ?? ""}
				extras={join(trigger.calendarIds)}
				onEvent={(event) =>
					update({ event, minutesBefore: event === "starting" ? (trigger.minutesBefore ?? 0) : undefined })
				}
				onMinutes={(minutesBefore) => update({ minutesBefore })}
				onQuery={(query) => update({ query })}
				onExtras={(value) => update({ calendarIds: optionalSplit(value) })}
			/>
		)
	if (trigger.kind === "todo")
		return (
			<EventTriggerFields
				kind="todo"
				event={trigger.event}
				minutesBefore={trigger.minutesBefore}
				query={trigger.todoId ? String(trigger.todoId) : ""}
				extras={join(trigger.tags)}
				onEvent={(event) =>
					update({ event, minutesBefore: event === "due" ? (trigger.minutesBefore ?? 0) : undefined })
				}
				onMinutes={(minutesBefore) => update({ minutesBefore })}
				onQuery={(value) => update({ todoId: value.trim() ? Number(value) : undefined })}
				onExtras={(value) => update({ tags: optionalSplit(value) })}
			/>
		)
	if (trigger.kind === "notification")
		return (
			<Stack gap="sm">
				<Select
					label="Notification event"
					data={["posted", "updated", "removed"]}
					value={trigger.event}
					onChange={(event) => event && update({ event })}
				/>
				<TextInput
					label="Applications"
					description="Comma-separated Android package names"
					value={join(trigger.packageNames)}
					onChange={(event) => update({ packageNames: optionalSplit(event.currentTarget.value) })}
				/>
				<TextInput
					label="Channels"
					value={join(trigger.channelIds)}
					onChange={(event) => update({ channelIds: optionalSplit(event.currentTarget.value) })}
				/>
				<TextInput
					label="Categories"
					value={join(trigger.categories)}
					onChange={(event) => update({ categories: optionalSplit(event.currentTarget.value) })}
				/>
				<TextInput
					label="Contains"
					value={trigger.query ?? ""}
					onChange={(event) => update({ query: event.currentTarget.value })}
				/>
			</Stack>
		)
	if (trigger.kind === "location")
		return (
			<Group grow align="flex-start">
				<Select
					label="Transition"
					data={["enter", "exit", "dwell"]}
					value={trigger.transition}
					onChange={(transition) => transition && update({ transition })}
				/>
				<TextInput
					label="Saved place ID"
					required
					value={trigger.placeId}
					onChange={(event) => update({ placeId: event.currentTarget.value })}
				/>
			</Group>
		)
	if (trigger.kind === "activity")
		return (
			<Stack gap="sm">
				<Select
					label="Transition"
					data={["enter", "exit"]}
					value={trigger.transition}
					onChange={(transition) => transition && update({ transition })}
				/>
				<TextInput
					label="Activities"
					description="stationary, walking, running, cycling, driving"
					value={join(trigger.activities)}
					onChange={(event) => update({ activities: split(event.currentTarget.value) })}
				/>
			</Stack>
		)
	if (trigger.kind === "charging")
		return (
			<Group grow align="flex-start">
				<Select
					label="State"
					data={["connected", "disconnected"]}
					value={trigger.state}
					onChange={(state) => state && update({ state })}
				/>
				<NumberInput
					label="Battery threshold (optional)"
					min={0}
					max={100}
					value={trigger.batteryPercent ?? ""}
					onChange={(value) => update({ batteryPercent: value === "" ? undefined : numeric(value, 0) })}
				/>
			</Group>
		)
	if (trigger.kind === "connectivity")
		return (
			<Stack gap="sm">
				<Select
					label="State"
					data={["online", "offline"]}
					value={trigger.state}
					onChange={(state) => state && update({ state })}
				/>
				<TextInput
					label="Network types"
					description="wifi, cellular, ethernet, vpn, other"
					value={join(trigger.networkTypes)}
					onChange={(event) => update({ networkTypes: optionalSplit(event.currentTarget.value) })}
				/>
			</Stack>
		)
	if (trigger.kind === "health")
		return (
			<Stack gap="sm">
				<Select
					label="Record event"
					data={["created", "updated"]}
					value={trigger.event}
					onChange={(event) => event && update({ event })}
				/>
				<TextInput
					label="Health Connect record types"
					required
					value={join(trigger.recordTypes)}
					onChange={(event) => update({ recordTypes: split(event.currentTarget.value) })}
				/>
			</Stack>
		)
	return (
		<TextInput
			label="Clara event types"
			required
			description="For example chat.completed, autonomy.finished"
			value={join(trigger.eventTypes)}
			onChange={(event) => update({ eventTypes: split(event.currentTarget.value) })}
		/>
	)
}

function EventTriggerFields({
	kind,
	event,
	minutesBefore,
	query,
	extras,
	onEvent,
	onMinutes,
	onQuery,
	onExtras,
}: {
	kind: "calendar" | "todo"
	event: string
	minutesBefore?: number
	query: string
	extras: string
	onEvent: (event: string) => void
	onMinutes: (value: number | undefined) => void
	onQuery: (value: string) => void
	onExtras: (value: string) => void
}) {
	const events =
		kind === "calendar"
			? ["created", "updated", "deleted", "starting"]
			: ["created", "updated", "completed", "reopened", "due"]
	const timed = event === (kind === "calendar" ? "starting" : "due")
	return (
		<Stack gap="sm">
			<Select
				label={`${kind === "calendar" ? "Calendar" : "Todo"} event`}
				data={events}
				value={event}
				onChange={(value) => value && onEvent(value)}
			/>
			{timed ? (
				<NumberInput
					label="Minutes before"
					min={0}
					max={43_200}
					value={minutesBefore ?? 0}
					onChange={(value) => onMinutes(numeric(value, 0))}
				/>
			) : null}
			<TextInput
				label={kind === "calendar" ? "Title or description contains" : "Todo ID (optional)"}
				value={query}
				onChange={(event) => onQuery(event.currentTarget.value)}
			/>
			<TextInput
				label={kind === "calendar" ? "Calendar IDs" : "Tags"}
				description="Comma-separated"
				value={extras}
				onChange={(event) => onExtras(event.currentTarget.value)}
			/>
		</Stack>
	)
}

function ActionFields({ state, onChange }: { state: EditorState; onChange: (patch: Partial<EditorState>) => void }) {
	if (actionKind(state) === "phone_command")
		return (
			<Textarea
				label="Validated phone command (JSON)"
				description="The command is validated and constrained by the selected authority before it can be saved."
				autosize
				minRows={5}
				value={state.phoneCommand}
				onChange={(event) => onChange({ phoneCommand: event.currentTarget.value })}
			/>
		)
	const action = state.action
	const update = (patch: Record<string, unknown>) => onChange({ action: { ...action, ...patch } })
	if (action.kind === "record")
		return (
			<Text size="sm" c="dimmed">
				Record the matching event in immutable rule history without taking an action.
			</Text>
		)
	if (action.kind === "notify")
		return (
			<Stack gap="sm">
				<TextInput
					label="Title"
					required
					value={action.title}
					onChange={(event) => update({ title: event.currentTarget.value })}
				/>
				<Textarea
					label="Message"
					required
					value={action.body}
					onChange={(event) => update({ body: event.currentTarget.value })}
				/>
				<TextInput
					label="Destination (optional)"
					value={action.destination ?? ""}
					onChange={(event) => update({ destination: event.currentTarget.value })}
				/>
			</Stack>
		)
	if (action.kind === "todo_create")
		return (
			<Stack gap="sm">
				<TextInput
					label="Todo title"
					required
					value={action.title}
					onChange={(event) => update({ title: event.currentTarget.value })}
				/>
				<Textarea
					label="Description"
					value={action.description ?? ""}
					onChange={(event) => update({ description: event.currentTarget.value })}
				/>
				<TextInput
					label="Tags"
					description="Comma-separated, first tag is the main tag"
					value={join(action.tags)}
					onChange={(event) => update({ tags: optionalSplit(event.currentTarget.value) })}
				/>
			</Stack>
		)
	return (
		<Textarea
			label="Prompt for Clara"
			required
			autosize
			minRows={4}
			value={action.prompt}
			onChange={(event) => update({ prompt: event.currentTarget.value })}
		/>
	)
}

export function automationSummary(rule: AutomationRule): string {
	return `${triggerSummary(rule.trigger)} → ${actionSummary(rule.action)}`
}

function triggerSummary(trigger: AutomationTrigger): string {
	if (trigger.kind === "time") return `${dateValue(trigger.at)} ${timeValue(trigger.at) || "all day"}`
	if (trigger.kind === "calendar") return `calendar ${trigger.event}`
	if (trigger.kind === "todo") return `todo ${trigger.event}`
	if (trigger.kind === "notification") return `notification ${trigger.event}`
	if (trigger.kind === "location") return `${trigger.transition} place`
	if (trigger.kind === "activity") return `${trigger.transition} ${trigger.activities.join(" or ")}`
	if (trigger.kind === "charging") return `charging ${trigger.state}`
	if (trigger.kind === "connectivity") return `network ${trigger.state}`
	if (trigger.kind === "health") return `health ${trigger.event}`
	return trigger.eventTypes.join(" or ")
}

function actionSummary(action: AutomationAction): string {
	if (action.kind === "record") return "record"
	if (action.kind === "notify") return "notify"
	if (action.kind === "todo_create") return "create todo"
	if (action.kind === "ask_clara") return "ask Clara"
	return action.commandKind.replaceAll("_", " ")
}

export function editorStateToInput(state: EditorState): AutomationRuleInput {
	const name = state.name.trim()
	if (!name) throw new Error("Name is required")
	const needsPhone = PHONE_TRIGGER_KINDS.has(state.trigger.kind) || actionKind(state) === "phone_command"
	const deviceId = state.deviceId ? Number(state.deviceId) : null
	if (needsPhone && (!Number.isSafeInteger(deviceId) || deviceId === null || deviceId < 1))
		throw new Error("Choose a paired phone")
	const trigger =
		state.trigger.kind === "time"
			? { ...state.trigger, recurrence: parseOptionalJson(state.recurrenceJson) }
			: state.trigger
	let action: AutomationActionInput = state.action
	if (actionKind(state) === "phone_command") {
		const request = parseJsonObject(state.phoneCommand, "Phone command")
		if (typeof request.kind !== "string" || !request.kind) throw new Error("Phone command kind is required")
		action = { kind: "phone_command", request: request as Record<string, unknown> & { kind: string } }
	}
	return {
		name,
		enabled: state.enabled,
		authority: state.authority,
		trigger,
		action,
		device_id: needsPhone ? deviceId : null,
		cooldown_minutes: Math.floor(state.cooldownMinutes),
		retention_days: Math.floor(state.retentionDays),
	}
}

export function editorFromRule(rule: AutomationRule): EditorState {
	const phone = rule.action.kind === "phone_command" ? storedPhoneCommand(rule.action) : ""
	return {
		id: rule.id,
		revision: rule.revision,
		name: rule.name,
		enabled: rule.enabled,
		authority: rule.authority,
		deviceId: rule.device_id === null ? null : String(rule.device_id),
		trigger: structuredClone(rule.trigger),
		recurrenceJson:
			rule.trigger.kind === "time" && rule.trigger.recurrence
				? JSON.stringify(rule.trigger.recurrence, null, 2)
				: "",
		actionKind: rule.action.kind,
		action: rule.action.kind === "phone_command" ? newAction("notify") : structuredClone(rule.action),
		phoneCommand: phone,
		cooldownMinutes: rule.cooldown_minutes,
		retentionDays: rule.retention_days,
	}
}

function newEditor(): EditorState {
	return {
		id: null,
		revision: null,
		name: "",
		enabled: true,
		authority: "confirmation",
		deviceId: null,
		trigger: newTrigger("time"),
		recurrenceJson: "",
		actionKind: "notify",
		action: newAction("notify"),
		phoneCommand: "",
		cooldownMinutes: 0,
		retentionDays: 90,
	}
}

function newTrigger(kind: TriggerKind): AutomationTrigger {
	if (kind === "time") {
		const now = new Date()
		return {
			kind,
			at: {
				year: now.getFullYear(),
				month: now.getMonth() + 1,
				day: now.getDate(),
				hour: now.getHours(),
				minute: now.getMinutes(),
				timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
			},
		}
	}
	if (kind === "calendar") return { kind, event: "starting", minutesBefore: 0 }
	if (kind === "todo") return { kind, event: "due", minutesBefore: 0 }
	if (kind === "notification") return { kind, event: "posted" }
	if (kind === "location") return { kind, transition: "enter", placeId: "" }
	if (kind === "activity") return { kind, transition: "enter", activities: ["walking"] }
	if (kind === "charging") return { kind, state: "connected" }
	if (kind === "connectivity") return { kind, state: "online" }
	if (kind === "health") return { kind, event: "created", recordTypes: [] }
	return { kind, eventTypes: [] }
}

function newAction(kind: Exclude<ActionKind, "phone_command">): EditorState["action"] {
	if (kind === "record") return { kind }
	if (kind === "notify") return { kind, title: "", body: "" }
	if (kind === "todo_create") return { kind, title: "" }
	return { kind, prompt: "" }
}

function actionKind(state: EditorState): ActionKind {
	return state.actionKind
}
function defaultPhoneCommand(): string {
	return JSON.stringify({ kind: "flashlight_set", enabled: true }, null, 2)
}
function actionOptionsForAuthority(authority: AutomationAuthority): { value: ActionKind; label: string }[] {
	if (authority === "observation") return [{ value: "record", label: "Record only" }]
	if (authority === "recommendation")
		return [
			{ value: "notify", label: "Notify" },
			{ value: "ask_clara", label: "Ask Clara" },
		]
	return [
		{ value: "notify", label: "Notify" },
		{ value: "todo_create", label: "Create todo" },
		{ value: "ask_clara", label: "Ask Clara" },
		{ value: "phone_command", label: "Phone action" },
	]
}
function authorityLabel(value: AutomationAuthority): string {
	return AUTHORITIES.find((item) => item.value === value)?.label ?? value
}
function authorityColor(value: AutomationAuthority): string {
	return value === "execution"
		? "red"
		: value === "confirmation"
			? "orange"
			: value === "observation"
				? "gray"
				: "blue"
}
function authorityExplanation(value: AutomationAuthority): string {
	if (value === "observation") return "Records the event and never acts."
	if (value === "recommendation") return "Presents advice but does not prepare or perform the action."
	if (value === "preparation") return "Prepares a reviewable action without performing it."
	if (value === "confirmation") return "Waits for explicit confirmation before performing the action."
	return "Performs only actions that are safe and explicitly eligible for unattended execution."
}
function dateValue(at: { year: number; month: number; day: number }): string {
	return `${at.year}-${pad(at.month)}-${pad(at.day)}`
}
function timeValue(at: { hour?: number; minute?: number }): string {
	return at.hour === undefined ? "" : `${pad(at.hour)}:${pad(at.minute ?? 0)}`
}
function parseDate(value: string): Partial<{ year: number; month: number; day: number }> {
	const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value)
	return match ? { year: +match[1], month: +match[2], day: +match[3] } : {}
}
function parseTime(value: string): { hour?: number; minute?: number; second?: number } {
	const match = /^(\d{2}):(\d{2})$/.exec(value)
	return match ? { hour: +match[1], minute: +match[2] } : { hour: undefined, minute: undefined, second: undefined }
}
function pad(value: number): string {
	return String(value).padStart(2, "0")
}
function join(value?: string[]): string {
	return value?.join(", ") ?? ""
}
function split(value: string): string[] {
	return [
		...new Set(
			value
				.split(",")
				.map((item) => item.trim())
				.filter(Boolean),
		),
	]
}
function optionalSplit(value: string): string[] | undefined {
	const values = split(value)
	return values.length ? values : undefined
}
function numeric(value: string | number, fallback: number): number {
	return typeof value === "number" && Number.isFinite(value) ? value : fallback
}
function parseOptionalJson(value: string): Record<string, unknown> | null {
	return value.trim() ? parseJsonObject(value, "Recurrence") : null
}
function parseJsonObject(value: string, label: string): Record<string, unknown> {
	let parsed: unknown
	try {
		parsed = JSON.parse(value)
	} catch {
		throw new Error(`${label} must be valid JSON`)
	}
	if (!parsed || typeof parsed !== "object" || Array.isArray(parsed))
		throw new Error(`${label} must be a JSON object`)
	return parsed as Record<string, unknown>
}
function storedPhoneCommand(action: Extract<AutomationAction, { kind: "phone_command" }>): string {
	return JSON.stringify(
		{ kind: action.commandKind, ...(camelize(action.payload) as Record<string, unknown>) },
		null,
		2,
	)
}
function camelize(value: unknown): unknown {
	if (Array.isArray(value)) return value.map(camelize)
	if (!value || typeof value !== "object") return value
	return Object.fromEntries(
		Object.entries(value as Record<string, unknown>).map(([key, item]) => [
			key.replace(/_([a-z])/g, (_, letter: string) => letter.toUpperCase()),
			camelize(item),
		]),
	)
}
function errorText(error: unknown): string {
	return error instanceof Error ? error.message : String(error)
}

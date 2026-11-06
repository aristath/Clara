import { instantDateParts, timeInputParts, timeInputValue } from "../calendar/date-input"
import type {
	AutomationAction,
	AutomationActionInput,
	AutomationAuthority,
	AutomationRule,
	AutomationRuleInput,
	AutomationRun,
	AutomationTrigger,
} from "@clara/shared"
export type TriggerKind = AutomationTrigger["kind"]
export type ActionKind = AutomationActionInput["kind"]
export interface EditorState {
	id: string | null
	revision: number | null
	name: string
	enabled: boolean
	authority: AutomationAuthority
	trigger: AutomationTrigger
	actionKind: ActionKind
	action: AutomationActionInput
	cooldownMinutes: number
	retentionDays: number
}
export const AUTHORITIES: {
	value: AutomationAuthority
	label: string
}[] = [
	{ value: "observation", label: "Observe only" },
	{ value: "recommendation", label: "Recommend" },
	{ value: "preparation", label: "Prepare" },
	{ value: "confirmation", label: "Ask before acting" },
	{ value: "execution", label: "Execute when authorized" },
]
export const TRIGGERS: {
	value: TriggerKind
	label: string
}[] = [
	{ value: "time", label: "Time" },
	{ value: "calendar", label: "Calendar" },
	{ value: "todo", label: "Todo" },
	{ value: "clara", label: "Clara event" },
]

export function runPreview(run: AutomationRun): string {
	const preview = run.result?.preview
	if (!preview || typeof preview !== "object" || Array.isArray(preview)) return ""
	const value = preview as Record<string, unknown>
	if (value.kind === "notify") return [value.title, value.body].filter(isText).join(": ")
	if (value.kind === "todo_create") return isText(value.title) ? `Create todo “${value.title}”` : "Create todo"
	if (value.kind === "ask_clara") return isText(value.prompt) ? `Ask Clara: ${value.prompt}` : "Ask Clara"
	return ""
}
export function isText(value: unknown): value is string {
	return typeof value === "string" && value.length > 0
}
export function automationSummary(rule: AutomationRule): string {
	return `${triggerSummary(rule.trigger)} → ${actionSummary(rule.action)}`
}
export function triggerSummary(trigger: AutomationTrigger): string {
	if (trigger.kind === "time") return `${dateValue(trigger.at)} ${timeValue(trigger.at) || "all day"}`
	if (trigger.kind === "calendar") return `calendar ${trigger.event}`
	if (trigger.kind === "todo") return `todo ${trigger.event}`
	return trigger.eventTypes.join(" or ")
}
export function actionSummary(action: AutomationAction): string {
	if (action.kind === "record") return "record"
	if (action.kind === "notify") return "notify"
	if (action.kind === "todo_create") return "create todo"
	return "ask Clara"
}
export function editorStateToInput(state: EditorState): AutomationRuleInput {
	const name = state.name.trim()
	if (!name) throw new Error("Name is required")
	const trigger = state.trigger
	const action: AutomationActionInput = state.action
	return {
		name,
		enabled: state.enabled,
		authority: state.authority,
		trigger,
		action,
		cooldown_minutes: Math.floor(state.cooldownMinutes),
		retention_days: Math.floor(state.retentionDays),
	}
}
export function editorFromRule(rule: AutomationRule): EditorState {
	return {
		id: rule.id,
		revision: rule.revision,
		name: rule.name,
		enabled: rule.enabled,
		authority: rule.authority,
		trigger: structuredClone(rule.trigger),

		actionKind: rule.action.kind,
		action: structuredClone(rule.action),
		cooldownMinutes: rule.cooldown_minutes,
		retentionDays: rule.retention_days,
	}
}
export function newEditor(timeZone: string): EditorState {
	return {
		id: null,
		revision: null,
		name: "",
		enabled: true,
		authority: "confirmation",
		trigger: newTrigger("time", timeZone),
		actionKind: "notify",
		action: newAction("notify"),
		cooldownMinutes: 0,
		retentionDays: 90,
	}
}
export function newTrigger(kind: TriggerKind, timeZone: string): AutomationTrigger {
	if (kind === "time") return { kind, at: instantDateParts(Date.now(), timeZone) }

	if (kind === "calendar") return { kind, event: "starting", minutesBefore: 0 }
	if (kind === "todo") return { kind, event: "due", minutesBefore: 0 }
	return { kind, eventTypes: [] }
}
export function newAction(kind: ActionKind): EditorState["action"] {
	if (kind === "record") return { kind }
	if (kind === "notify") return { kind, title: "", body: "" }
	if (kind === "todo_create") return { kind, title: "" }
	return { kind, prompt: "" }
}
export function actionKind(state: EditorState): ActionKind {
	return state.actionKind
}
export function actionOptionsForAuthority(authority: AutomationAuthority): {
	value: ActionKind
	label: string
}[] {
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
	]
}
export function authorityLabel(value: AutomationAuthority): string {
	return AUTHORITIES.find((item) => item.value === value)?.label ?? value
}
export function authorityColor(value: AutomationAuthority): string {
	return value === "execution"
		? "red"
		: value === "confirmation"
			? "orange"
			: value === "observation"
				? "gray"
				: "blue"
}
export function authorityExplanation(value: AutomationAuthority): string {
	if (value === "observation") return "Records the event and never acts."
	if (value === "recommendation") return "Presents advice but does not prepare or perform the action."
	if (value === "preparation") return "Prepares a reviewable action without performing it."
	if (value === "confirmation") return "Waits for explicit confirmation before performing the action."
	return "Performs only actions that are safe and explicitly eligible for unattended execution."
}
export function dateValue(at: { year: number; month: number; day: number }): string {
	return `${at.year}-${pad(at.month)}-${pad(at.day)}`
}
export function timeValue(at: { hour?: number; minute?: number; second?: number; millisecond?: number }): string {
	return timeInputValue(at)
}
export function parseDate(value: string): Partial<{
	year: number
	month: number
	day: number
}> {
	const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value)
	return match ? { year: +match[1], month: +match[2], day: +match[3] } : {}
}
export function parseTime(value: string) {
	return timeInputParts(value) ?? { hour: undefined, minute: undefined, second: undefined, millisecond: undefined }
}
export function pad(value: number): string {
	return String(value).padStart(2, "0")
}
export function join(value?: string[]): string {
	return value?.join(", ") ?? ""
}
export function split(value: string): string[] {
	return [
		...new Set(
			value
				.split(",")
				.map((item) => item.trim())
				.filter(Boolean),
		),
	]
}
export function optionalSplit(value: string): string[] | undefined {
	const values = split(value)
	return values.length ? values : undefined
}
export function numeric(value: string | number, fallback: number): number {
	return typeof value === "number" && Number.isFinite(value) ? value : fallback
}

export function errorText(error: unknown): string {
	return error instanceof Error ? error.message : String(error)
}

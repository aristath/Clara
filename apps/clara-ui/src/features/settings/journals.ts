import { AUTHORITIES, editorStateToInput, type EditorState } from "../automations/view"
import type { AutomationDateParts, AutomationTrigger, AutomationActionInput, AutomationRuleInput } from "@clara/shared"
import { frequencies } from "../calendar/recurrence-fields"
import {
	normalizeToolPermissions,
	validateSoulDefinition,
	type MCPServerConfig,
	type ModelTemplateDocument,
	type SoundCatalog,
} from "@clara/shared"
import type { SettingsDraft } from "./view"
const object = (value: unknown): Record<string, unknown> => {
	if (!value || typeof value !== "object" || Array.isArray(value)) throw Error("Unreadable saved draft")
	return value as Record<string, unknown>
}
const text = (value: unknown): string => {
	if (typeof value !== "string") throw Error("Unreadable saved text")
	return value
}
const number = (value: unknown): number => {
	if ((typeof value !== "number" && typeof value !== "string") || !Number.isFinite(Number(value)))
		throw Error("Unreadable saved number")
	return Number(value)
}
const boolean = (value: unknown): boolean => {
	if (value === true || value === "true") return true
	if (value === false || value === "false") return false
	throw Error("Unreadable saved switch")
}
const strings = (value: unknown): string[] => {
	if (!Array.isArray(value)) throw Error("Unreadable saved list")
	return value.map(text)
}
const list = (value: unknown): unknown[] => {
	if (!Array.isArray(value)) throw Error("Unreadable saved list")
	return value
}
function server(value: unknown): MCPServerConfig {
	const item = object(value),
		result: MCPServerConfig = { name: text(item.name) }
	for (const key of ["title", "description", "command", "url", "group"] as const)
		if (item[key] !== undefined) result[key] = text(item[key])
	if (item.transport !== undefined) {
		if (!["stdio", "http", "http-adapter"].includes(text(item.transport))) throw Error("Unreadable saved transport")
		result.transport = item.transport as MCPServerConfig["transport"]
	}
	if (item.args !== undefined) result.args = strings(item.args)
	// Credentials are restored only from the fresh source by the caller.
	return result
}
/** Validate structure without rejecting incomplete but editable text or sequence drafts. */
export function settingsDraftFromJournal(value: unknown, defaults: SettingsDraft): SettingsDraft {
	const saved = object(value),
		result: Record<string, unknown> = { ...defaults }
	for (const [key, sample] of Object.entries(defaults)) {
		if (!(key in saved)) continue
		const item = saved[key]
		if (key === "llmApiKey" || key === "embeddingApiKey") continue
		if (key === "mcpServers") result[key] = list(item).map(server)
		else if (key === "soulDefinition") result[key] = validateSoulDefinition(item)
		else if (key === "chatCompaction") {
			const record = object(item)
			result[key] = {
				...defaults.chatCompaction,
				model: text(record.model),
				prompt: text(record.prompt),
				recentMessages: number(record.recentMessages),
			}
		} else if (key === "toolPermissions") {
			const record = object(item),
				profiles = object(record.profiles)
			for (const entry of Object.values(profiles)) {
				const profile = object(entry)
				if (!["allow", "deny"].includes(text(profile.default))) throw Error("Unreadable permission")
				for (const permission of Object.values(object(profile.tools)))
					if (!["allow", "deny"].includes(text(permission))) throw Error("Unreadable permission")
			}
			result[key] = normalizeToolPermissions(record)
		} else if (Array.isArray(sample)) result[key] = strings(item)
		else if (typeof sample === "boolean") result[key] = boolean(item)
		else if (typeof sample === "number") result[key] = number(item)
		else if (typeof sample === "string") result[key] = text(item)
		else if (sample === undefined) result[key] = item === undefined ? undefined : text(item)
		else throw Error("Unreadable saved setting")
	}
	return result as SettingsDraft
}
export function templateDraftFromJournal(value: unknown, model: string) {
	const saved = object(value),
		document = object(saved.document)
	if (document.model !== model) throw Error("Saved template belongs to another model")
	const baseline: ModelTemplateDocument = {
		model,
		template: text(document.template),
		enabled: boolean(document.enabled),
		revision: text(document.revision),
		path: text(document.path),
		supported: boolean(document.supported),
		original: document.original === null ? null : text(document.original),
	}
	return {
		template: text(saved.template),
		enabled: boolean(saved.enabled),
		request: text(saved.request),
		document: baseline,
	}
}
export function soundDraftFromJournal(value: unknown): SoundCatalog {
	const saved = object(value)
	return {
		revision: text(saved.revision),
		recordings: list(saved.recordings).map((value) => {
			const item = object(value)
			return {
				id: text(item.id),
				file: text(item.file),
				folder: text(item.folder),
				name: text(item.name),
				description: text(item.description),
				performer: text(item.performer),
				enabled: boolean(item.enabled),
			}
		}),
		presets: list(saved.presets).map((value) => {
			const item = object(value)
			return {
				name: text(item.name),
				description: text(item.description),
				sequence: text(item.sequence),
				enabled: boolean(item.enabled),
				...(item.loop === undefined ? {} : { loop: boolean(item.loop) }),
			}
		}),
	}
}
export function identityVersionsFromJournal(value: unknown): Partial<Record<"soul" | "user", number>> {
	const saved = object(value),
		result: Partial<Record<"soul" | "user", number>> = {}
	for (const key of ["soul", "user"] as const)
		if (saved[key] !== undefined) {
			const version = number(saved[key])
			if (!Number.isSafeInteger(version) || version < 0) throw Error("Unreadable identity version")
			result[key] = version
		}
	return result
}

function recurrence(value: unknown): Record<string, unknown> | null {
	if (value === null || value === undefined) return null
	const result = { ...object(value) }
	if (result.frequency !== undefined && !frequencies.includes(text(result.frequency)))
		throw Error("Unreadable recurrence frequency")
	for (const key of ["interval", "count"]) if (result[key] !== undefined) result[key] = number(result[key])
	if (result.until !== undefined) result.until = text(result.until)
	if (result.firstDayOfWeek !== undefined) result.firstDayOfWeek = text(result.firstDayOfWeek)
	if (result.byDay !== undefined)
		result.byDay = list(result.byDay).map((value) => {
			const day = object(value)
			return {
				...day,
				day: text(day.day),
				...(day.nthOfPeriod === undefined ? {} : { nthOfPeriod: number(day.nthOfPeriod) }),
			}
		})
	for (const key of [
		"byMonth",
		"byMonthDay",
		"byYearDay",
		"byWeekNo",
		"byHour",
		"byMinute",
		"bySecond",
		"bySetPosition",
	])
		if (result[key] !== undefined)
			result[key] = list(result[key]).map((item) =>
				key === "byMonth" && typeof item === "string" ? item : number(item),
			)
	return result
}

export function automationEditorFromJournal(value: unknown): EditorState {
	const saved = object(value),
		rawTrigger = object(saved.trigger),
		rawAction = object(saved.action)
	let trigger: AutomationTrigger, action: AutomationActionInput
	if (rawTrigger.kind === "time") {
		const source = object(rawTrigger.at),
			at: AutomationDateParts = {
				year: number(source.year),
				month: number(source.month),
				day: number(source.day),
			}
		for (const key of ["hour", "minute", "second"] as const)
			if (source[key] !== undefined) at[key] = number(source[key])
		// Millisecond precision is supported by the native schedule boundary as well.
		if (source.millisecond !== undefined) Object.assign(at, { millisecond: number(source.millisecond) })
		if (source.timeZone !== undefined) at.timeZone = text(source.timeZone)
		trigger = {
			...rawTrigger,
			kind: "time",
			at,
			...(rawTrigger.recurrence === undefined ? {} : { recurrence: recurrence(rawTrigger.recurrence) }),
		}
	} else if (rawTrigger.kind === "calendar") {
		const event = text(rawTrigger.event)
		if (!["created", "updated", "deleted", "starting"].includes(event)) throw Error("Unreadable calendar event")
		trigger = {
			...rawTrigger,
			kind: "calendar",
			event: event as "created" | "updated" | "deleted" | "starting",
			...(rawTrigger.query === undefined ? {} : { query: text(rawTrigger.query) }),
			...(rawTrigger.minutesBefore === undefined ? {} : { minutesBefore: number(rawTrigger.minutesBefore) }),
		}
	} else if (rawTrigger.kind === "todo") {
		const event = text(rawTrigger.event)
		if (!["created", "updated", "completed", "reopened", "due"].includes(event))
			throw Error("Unreadable todo event")
		trigger = {
			...rawTrigger,
			kind: "todo",
			event: event as "created" | "updated" | "completed" | "reopened" | "due",
			...(rawTrigger.minutesBefore === undefined ? {} : { minutesBefore: number(rawTrigger.minutesBefore) }),
			...(rawTrigger.todoId === undefined ? {} : { todoId: number(rawTrigger.todoId) }),
			...(rawTrigger.tags === undefined ? {} : { tags: strings(rawTrigger.tags) }),
		}
	} else if (rawTrigger.kind === "clara")
		trigger = { ...rawTrigger, kind: "clara", eventTypes: strings(rawTrigger.eventTypes) }
	else throw Error("Unreadable automation trigger")
	if (rawAction.kind === "record") action = { kind: "record" }
	else if (rawAction.kind === "notify")
		action = { kind: "notify", title: text(rawAction.title), body: text(rawAction.body) }
	else if (rawAction.kind === "todo_create")
		action = {
			kind: "todo_create",
			title: text(rawAction.title),
			...(rawAction.description === undefined ? {} : { description: text(rawAction.description) }),
			...(rawAction.tags === undefined ? {} : { tags: strings(rawAction.tags) }),
		}
	else if (rawAction.kind === "ask_clara") action = { kind: "ask_clara", prompt: text(rawAction.prompt) }
	else throw Error("Unreadable automation action")
	const authority = AUTHORITIES.find((item) => item.value === saved.authority)?.value
	if (!authority || saved.actionKind !== action.kind) throw Error("Unreadable automation authority or action")
	return {
		id: saved.id === null ? null : text(saved.id),
		revision: saved.revision === null ? null : number(saved.revision),
		name: text(saved.name),
		enabled: boolean(saved.enabled),
		authority,
		trigger,
		actionKind: action.kind,
		action,
		cooldownMinutes: number(saved.cooldownMinutes),
		retentionDays: number(saved.retentionDays),
	}
}
export function automationJournal(value: unknown) {
	const saved = object(value),
		editor = saved.editor ? automationEditorFromJournal(saved.editor) : null,
		snapshot = saved.snapshot ? (JSON.parse(text(saved.snapshot)) as unknown) : null
	const baseline = snapshot === null ? null : automationEditorFromJournal(snapshot)
	const decisions = object(saved.pendingDecisions ?? {}),
		pendingDecisions: Record<string, { status: string; action: "approve" | "deny" | "cancel" }> = {}
	for (const [id, value] of Object.entries(decisions)) {
		const decision = object(value)
		if (!["approve", "deny", "cancel"].includes(text(decision.action))) throw Error("Unreadable pending decision")
		pendingDecisions[id] = {
			status: text(decision.status),
			action: decision.action as "approve" | "deny" | "cancel",
		}
	}
	let pendingCreate: { before: string[]; input: AutomationRuleInput } | null = null
	if (saved.pendingCreate) {
		const pending = object(saved.pendingCreate),
			input = object(pending.input)
		const state = automationEditorFromJournal({
			id: null,
			revision: null,
			name: input.name,
			enabled: input.enabled ?? true,
			authority: input.authority,
			trigger: input.trigger,
			actionKind: object(input.action).kind,
			action: input.action,
			cooldownMinutes: input.cooldown_minutes ?? 0,
			retentionDays: input.retention_days ?? 90,
		})
		pendingCreate = { before: strings(pending.before), input: editorStateToInput(state) }
	}
	return { editor, snapshot: JSON.stringify(baseline), pendingCreate, pendingDecisions }
}

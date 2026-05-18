import { getAvatarStatus, setAvatarExpression } from "./client"
import { loadAvatarRules } from "./rules"
import { subscribeActivity, type ActivityEnvelope } from "../observability/activity"
import type { AvatarExpressionRule, AvatarStatus, AvatarValue } from "$lib/types/avatar"

const RAMP_TICK_MS = 2000

interface ActiveAvatarRule {
	key: string
	rule: AvatarExpressionRule
	startedAt: number
	runId: string
	requestIndex: string
	toolCallId: string
	taskId: string
	stepId: string
	timer: ReturnType<typeof setInterval> | null
	holdTimer: ReturnType<typeof setTimeout> | null
}

let started = false
let unsubscribe: (() => void) | null = null
let currentAvatar: AvatarStatus | null = null
let baseAvatar: AvatarStatus | null = null
const activeRules = new Map<string, ActiveAvatarRule>()

export function startAvatarExpressionController(): void {
	if (started) return
	started = true
	unsubscribe = subscribeActivity((event) => {
		void handleActivity(event).catch((err: unknown) => {
			console.warn("avatar expression controller skipped event:", err instanceof Error ? err.message : String(err))
		})
	})
}

export function stopAvatarExpressionControllerForTests(): void {
	unsubscribe?.()
	unsubscribe = null
	started = false
	for (const active of activeRules.values()) clearActiveTimers(active)
	activeRules.clear()
	currentAvatar = null
	baseAvatar = null
}

async function handleActivity(envelope: ActivityEnvelope): Promise<void> {
	const event = envelope.event
	const eventType = typeof event.type === "string" ? event.type : envelope.type
	for (const endKey of endKeysFor(eventType, event)) {
		await finishActiveRule(endKey)
	}

	const rules = loadAvatarRules()
		.filter((rule) => rule.enabled && rule.eventType === eventType && ruleMatches(rule, event))
		.sort((a, b) => a.priority - b.priority || a.updatedAt - b.updatedAt)

	for (const rule of rules) {
		await activateRule(rule, event)
	}
}

async function activateRule(rule: AvatarExpressionRule, event: Record<string, unknown>): Promise<void> {
	const key = activeKeyFor(rule.eventType, event, rule)
	const existing = activeRules.get(key)
	if (existing) {
		existing.rule = rule
		existing.startedAt = Date.now()
		await applyIfTopRule(existing)
		return
	}

	const previous = await safeAvatarStatus()
	if (activeRules.size === 0) {
		baseAvatar = previous
		if (previous) currentAvatar = previous
	}
	const active: ActiveAvatarRule = {
		key,
		rule,
		startedAt: Date.now(),
		...activeFieldsFor(event),
		timer: null,
		holdTimer: null,
	}
	activeRules.set(key, active)
	try {
		await applyIfTopRule(active)
	} catch (err) {
		activeRules.delete(key)
		if (activeRules.size === 0) baseAvatar = null
		throw err
	}

	const hasNaturalEnd = naturalEndTypes(rule.eventType).length > 0
	if (hasNaturalEnd) {
		active.timer = setInterval(() => {
			void applyIfTopRule(active).catch((err: unknown) => {
				console.warn("avatar ramp update failed:", err instanceof Error ? err.message : String(err))
			})
		}, RAMP_TICK_MS)
		active.timer.unref?.()
		return
	}

	const holdMs = Math.max(0, rule.holdSeconds * 1000)
	if (holdMs > 0) {
		active.holdTimer = setTimeout(() => {
			void finishActiveRule(key).catch((err: unknown) => {
				console.warn("avatar hold restore failed:", err instanceof Error ? err.message : String(err))
			})
		}, holdMs)
		active.holdTimer.unref?.()
	} else {
		activeRules.delete(key)
		if (activeRules.size === 0) baseAvatar = null
	}
}

async function finishActiveRule(key: string): Promise<void> {
	const active = activeRules.get(key)
	if (!active) return
	activeRules.delete(key)
	clearActiveTimers(active)
	await restoreAfter(active)
}

async function restoreAfter(active: ActiveAvatarRule): Promise<void> {
	if (await stopRulesIfAvatarChangedExternally()) return
	const next = topActiveRule()
	if (next) {
		await applyIfTopRule(next)
		return
	}
	const restoreAvatar = baseAvatar
	baseAvatar = null
	if (active.rule.restore === "none") return
	if (active.rule.restore === "idle") {
		await applyAvatar("idle", 0)
		return
	}
	if (restoreAvatar) {
		await applyAvatar(restoreAvatar.expression, restoreAvatar.value)
	}
}

async function applyActiveRule(active: ActiveAvatarRule): Promise<void> {
	const elapsedMs = Date.now() - active.startedAt
	const value = valueForRule(active.rule, elapsedMs)
	await applyAvatar(active.rule.expression, value)
}

async function applyIfTopRule(active: ActiveAvatarRule): Promise<void> {
	if (topActiveRule()?.key !== active.key) return
	if (await stopRulesIfAvatarChangedExternally()) return
	await applyActiveRule(active)
}

async function applyAvatar(expression: string, value: AvatarValue): Promise<void> {
	currentAvatar = await setAvatarExpression(expression, value)
}

async function stopRulesIfAvatarChangedExternally(): Promise<boolean> {
	if (!currentAvatar) return false
	const status = await safeAvatarStatus()
	if (!status || sameAvatarStatus(status, currentAvatar)) return false
	for (const active of activeRules.values()) clearActiveTimers(active)
	activeRules.clear()
	baseAvatar = null
	currentAvatar = status
	return true
}

async function safeAvatarStatus(): Promise<AvatarStatus | null> {
	try {
		return await getAvatarStatus()
	} catch {
		return null
	}
}

function valueForRule(rule: AvatarExpressionRule, elapsedMs: number): AvatarValue {
	return avatarRuleValueAt(rule, elapsedMs)
}

export function avatarRuleValueAt(rule: AvatarExpressionRule, elapsedMs: number): AvatarValue {
	const durationMs = Math.max(0, rule.rampTimeSeconds * 1000)
	const progress = durationMs <= 0 ? 1 : Math.min(1, elapsedMs / durationMs)
	const min = interpolate(rule.rangeMin, rule.finalRangeMin, progress)
	const max = interpolate(rule.rangeMax, rule.finalRangeMax, progress)
	const low = roundIntensity(Math.min(min, max))
	const high = roundIntensity(Math.max(min, max))
	return low === high ? low : [low, high]
}

function interpolate(from: number, to: number, progress: number): number {
	return from + (to - from) * progress
}

function roundIntensity(value: number): number {
	return Math.max(0, Math.min(1, Math.round(value * 1000) / 1000))
}

function topActiveRule(): ActiveAvatarRule | null {
	return [...activeRules.values()]
		.sort((a, b) => b.rule.priority - a.rule.priority || b.startedAt - a.startedAt)[0] ?? null
}

function clearActiveTimers(active: ActiveAvatarRule): void {
	if (active.timer) clearInterval(active.timer)
	if (active.holdTimer) clearTimeout(active.holdTimer)
	active.timer = null
	active.holdTimer = null
}

function ruleMatches(rule: AvatarExpressionRule, event: Record<string, unknown>): boolean {
	if (rule.filter.toolName && event.name !== rule.filter.toolName) return false
	if (rule.filter.taskId && event.taskId !== rule.filter.taskId) return false
	if (rule.filter.stepId && event.stepId !== rule.filter.stepId) return false
	if (rule.filter.channel && event.channel !== rule.filter.channel) return false
	if (rule.filter.errorOnly && typeof event.error !== "string" && event.status !== "error" && event.type !== "task.failed" && event.type !== "autonomy.error") {
		return false
	}
	return true
}

function activeKeyFor(eventType: string, event: Record<string, unknown>, rule: AvatarExpressionRule): string {
	const runId = fieldString(event.runId)
	const requestIndex = fieldString(event.requestIndex)
	const toolCallId = fieldString(event.toolCallId)
	const taskId = fieldString(event.taskId)
	const stepId = fieldString(event.stepId)
	return [
		eventType,
		rule.id,
		runId,
		requestIndex,
		toolCallId,
		taskId,
		stepId,
	].filter(Boolean).join(":")
}

function endKeysFor(eventType: string, event: Record<string, unknown>): string[] {
	const fields = activeFieldsFor(event)
	const candidates = [...activeRules.values()].filter((active) => {
		if (!naturalEndTypes(active.rule.eventType).includes(eventType)) return false
		if (fields.runId && active.runId !== fields.runId) return false
		if (fields.requestIndex && active.requestIndex !== fields.requestIndex) return false
		if (fields.toolCallId && active.toolCallId !== fields.toolCallId) return false
		if (fields.taskId && active.taskId !== fields.taskId) return false
		if (fields.stepId && active.stepId !== fields.stepId) return false
		return true
	})
	return candidates.map((active) => active.key)
}

function naturalEndTypes(eventType: string): string[] {
	switch (eventType) {
		case "chat.started":
			return ["chat.finished", "chat.failed", "chat.cancelled"]
		case "llm.request.started":
			return ["llm.request.finished", "chat.failed", "chat.cancelled"]
		case "llm.first_token":
			return ["llm.request.finished", "chat.failed", "chat.cancelled"]
		case "tool.call.started":
			return ["tool.call.finished", "chat.failed", "chat.cancelled"]
		case "task.started":
			return ["task.finished", "task.failed", "task.cancelled"]
		case "task.step.started":
			return ["task.step.finished", "task.step.failed", "task.cancelled", "task.failed"]
		case "autonomy.started":
			return ["autonomy.finished", "autonomy.error", "autonomy.cancelled"]
		default:
			return []
	}
}

function fieldString(value: unknown): string {
	if (typeof value === "string") return value
	if (typeof value === "number" && Number.isFinite(value)) return String(value)
	return ""
}

function activeFieldsFor(event: Record<string, unknown>): Pick<ActiveAvatarRule, "runId" | "requestIndex" | "toolCallId" | "taskId" | "stepId"> {
	return {
		runId: fieldString(event.runId),
		requestIndex: fieldString(event.requestIndex),
		toolCallId: fieldString(event.toolCallId),
		taskId: fieldString(event.taskId),
		stepId: fieldString(event.stepId),
	}
}

function sameAvatarStatus(a: AvatarStatus, b: AvatarStatus): boolean {
	return a.expression === b.expression && sameAvatarValue(a.value, b.value)
}

function sameAvatarValue(a: AvatarValue, b: AvatarValue): boolean {
	if (typeof a === "number" && typeof b === "number") return a === b
	return Array.isArray(a)
		&& Array.isArray(b)
		&& a.length === b.length
		&& a.every((value, index) => value === b[index])
}

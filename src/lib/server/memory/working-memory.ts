import { getAppHandle, type AppHandle, type ProactiveAction, type WorkingMemory } from "../core/app-db"
import { loadSettings } from "../core/settings"
import type { Settings } from "$lib/types/settings"
import { createMemoryStore } from "./factory"
import type { MemoryRecord, MemoryStore } from "./store"

const WORKING_MEMORY_TAG = "working-memory"
const DEFAULT_PAST_DAYS = 7
const DEFAULT_FUTURE_DAYS = 7
const DAY_MS = 24 * 60 * 60 * 1000

export interface WorkingMemoryReminderInput {
	dueAt: number
	message: string
	silent?: boolean
}

export interface CreateWorkingMemoryInput {
	content: string
	userId: string
	eventAt?: number | null
	activeUntil: number
	tags?: string[]
	metadata?: Record<string, unknown>
	reminder?: WorkingMemoryReminderInput | null
}

export interface CreateWorkingMemoryResult {
	memory: WorkingMemory
	actions: ProactiveAction[]
}

interface WorkingMemoryDeps {
	app?: AppHandle
	memoryStore?: MemoryStore
	now?: number
}

interface WorkingMemoryContextOptions extends WorkingMemoryDeps {
	settings?: Pick<Settings, "workingMemoryContext">
}

export async function createWorkingMemory(
	input: CreateWorkingMemoryInput,
	deps: WorkingMemoryDeps = {},
): Promise<CreateWorkingMemoryResult> {
	const content = requiredText(input.content, "content")
	const userId = requiredText(input.userId, "userId")
	const eventAt = optionalTimestamp(input.eventAt, "eventAt")
	const activeUntil = requiredTimestamp(input.activeUntil, "activeUntil")
	const now = deps.now ?? Date.now()
	const memoryStore = await resolveMemoryStore(deps)
	const app = deps.app ?? getAppHandle()

	const stored = await memoryStore.store({
		content,
		tags: uniqueStrings([...(input.tags ?? []), WORKING_MEMORY_TAG]),
		metadata: workingMemoryMetadata(input.metadata, eventAt, activeUntil),
	})

	const memory = app.upsertWorkingMemory({
		memoryId: stored.id,
		userId,
		eventAt,
		activeUntil,
	}, now)

	const actions: ProactiveAction[] = []
	if (input.reminder) {
		actions.push(app.createProactiveAction({
			userId,
			memoryId: memory.memoryId,
			kind: "notify",
			dueAt: requiredTimestamp(input.reminder.dueAt, "reminder.dueAt"),
			payload: {
				message: requiredText(input.reminder.message, "reminder.message"),
				silent: input.reminder.silent === true,
			},
		}, now))
	}

	return { memory, actions }
}

export async function formatWorkingMemoryContext(
	userId: string,
	options: WorkingMemoryContextOptions = {},
): Promise<string | null> {
	const app = options.app ?? getAppHandle()
	const memoryStore = await resolveMemoryStore(options)
	const now = options.now ?? Date.now()
	const window = workingMemoryContextWindow(options.settings, now)
	const rows = app
		.listActiveWorkingMemories(requiredText(userId, "userId"), now)
		.filter((row) => workingMemoryOverlapsWindow(row, window))
	const records = await loadWorkingMemoryRecords(memoryStore, rows)
	if (!records.length) return null

	const lines = [
		"# Working Memory",
		"These are current short-term memories. Use them when relevant; newer user messages win.",
		"",
	]
	for (const { row, record } of records) {
		const dates = [
			row.eventAt ? `event_at=${new Date(row.eventAt).toISOString()}` : null,
			row.activeUntil ? `active_until=${new Date(row.activeUntil).toISOString()}` : null,
		].filter(Boolean).join(" ")
		const prefix = dates ? `- (${row.memoryId} ${dates}) ` : `- (${row.memoryId}) `
		const line = `${prefix}${compactText(record.content)}`
		lines.push(line)
	}

	return lines.length > 3 ? lines.join("\n") : null
}

export async function expireDueWorkingMemories(
	options: WorkingMemoryDeps & { limit?: number } = {},
): Promise<string[]> {
	const app = options.app ?? getAppHandle()
	const memoryStore = await resolveMemoryStore(options)
	const now = options.now ?? Date.now()
	const expired = app.listExpiredWorkingMemories(now, options.limit ?? 25)
	const ids: string[] = []
	for (const memory of expired) {
		await memoryStore.delete(memory.memoryId)
		app.cancelProactiveActionsForMemory(memory.memoryId, now)
		app.updateWorkingMemory(memory.memoryId, { status: "expired" }, now)
		ids.push(memory.memoryId)
	}
	return ids
}

async function loadWorkingMemoryRecords(
	memoryStore: MemoryStore,
	rows: WorkingMemory[],
): Promise<Array<{ row: WorkingMemory; record: MemoryRecord }>> {
	const records: Array<{ row: WorkingMemory; record: MemoryRecord }> = []
	for (const row of rows) {
		const record = await memoryStore.get(row.memoryId)
		if (!record?.content?.trim()) continue
		records.push({ row, record })
	}
	return records
}

async function resolveMemoryStore(deps: WorkingMemoryDeps): Promise<MemoryStore> {
	if (deps.memoryStore) return deps.memoryStore
	return createMemoryStore(await loadSettings())
}

function workingMemoryMetadata(
	metadata: Record<string, unknown> | undefined,
	eventAt: number | null,
	activeUntil: number | null,
): Record<string, unknown> {
	return {
		...(metadata ?? {}),
		kind: "short_term",
		memory_scope: "working",
		...(eventAt === null ? {} : { event_at: new Date(eventAt).toISOString() }),
		...(activeUntil === null ? {} : { active_until: new Date(activeUntil).toISOString() }),
	}
}

function requiredText(value: string, field: string): string {
	if (typeof value !== "string" || !value.trim()) throw new Error(`${field} is required`)
	return value.trim()
}

function optionalTimestamp(value: number | null | undefined, field: string): number | null {
	if (value === undefined || value === null) return null
	return requiredTimestamp(value, field)
}

function requiredTimestamp(value: number | null | undefined, field: string): number {
	if (value === undefined || value === null) throw new Error(`${field} is required`)
	if (typeof value !== "number" || !Number.isFinite(value)) throw new Error(`${field} must be a finite epoch millisecond timestamp`)
	return Math.floor(value)
}

function uniqueStrings(values: string[]): string[] {
	return [...new Set(values.map((value) => value.trim()).filter(Boolean))]
}

function compactText(value: string): string {
	return value.replace(/\s+/g, " ").trim()
}

function workingMemoryContextWindow(settings: Pick<Settings, "workingMemoryContext"> | undefined, now: number): { from: number; to: number } {
	const pastDays = nonNegativeNumber(settings?.workingMemoryContext?.pastDays, DEFAULT_PAST_DAYS)
	const futureDays = nonNegativeNumber(settings?.workingMemoryContext?.futureDays, DEFAULT_FUTURE_DAYS)
	return {
		from: now - pastDays * DAY_MS,
		to: now + futureDays * DAY_MS,
	}
}

function workingMemoryOverlapsWindow(memory: WorkingMemory, window: { from: number; to: number }): boolean {
	const start = memory.eventAt ?? memory.createdAt
	const end = memory.activeUntil ?? start
	return start <= window.to && end >= window.from
}

function nonNegativeNumber(value: number | undefined, fallback: number): number {
	return typeof value === "number" && Number.isFinite(value) ? Math.max(0, value) : fallback
}

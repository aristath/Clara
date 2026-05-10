import { getAppHandle, type AppHandle, type WorkingMemory } from "../core/app-db"
import { loadSettings } from "../core/settings"
import type { Settings } from "$lib/types/settings"
import { createMemoryStore } from "./factory"
import type { MemoryRecord, MemoryStore } from "./store"

const WORKING_MEMORY_TAG = "working-memory"
const DEFAULT_PAST_DAYS = 7
const DEFAULT_FUTURE_DAYS = 7
const DAY_MS = 24 * 60 * 60 * 1000

export interface CreateWorkingMemoryInput {
	content: string
	userId: string
	eventAt: number
	tags?: string[]
	metadata?: Record<string, unknown>
}

export interface CreateWorkingMemoryResult {
	memory: WorkingMemory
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
	const eventAt = requiredTimestamp(input.eventAt, "eventAt")
	const now = deps.now ?? Date.now()
	const memoryStore = await resolveMemoryStore(deps)
	const app = deps.app ?? getAppHandle()

	const stored = await memoryStore.store({
		content,
		tags: uniqueStrings([...(input.tags ?? []), WORKING_MEMORY_TAG]),
		metadata: workingMemoryMetadata(input.metadata, eventAt),
	})

	const memory = app.upsertWorkingMemory({
		memoryId: stored.id,
		userId,
		eventAt,
	}, now)

	return { memory }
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
		.listActiveWorkingMemories(requiredText(userId, "userId"))
		.filter((row) => workingMemoryOverlapsWindow(row, window))
	const records = await loadWorkingMemoryRecords(memoryStore, rows)
	if (!records.length) return null

	const lines = [
		"# Working Memory",
		"These are current short-term memories. Use them when relevant; newer user messages win.",
		"",
	]
	for (const { row, record } of records) {
		if (row.eventAt === null) continue
		const dates = [
			`event_at=${new Date(row.eventAt).toISOString()}`,
			row.notifiedAt ? `notified_at=${new Date(row.notifiedAt).toISOString()}` : null,
		].filter(Boolean).join(" ")
		const line = `- (${row.memoryId} ${dates}) ${compactText(record.content)}`
		lines.push(line)
	}

	return lines.length > 3 ? lines.join("\n") : null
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
	eventAt: number,
): Record<string, unknown> {
	return {
		...(metadata ?? {}),
		kind: "short_term",
		memory_scope: "working",
		event_at: new Date(eventAt).toISOString(),
	}
}

function requiredText(value: string, field: string): string {
	if (typeof value !== "string" || !value.trim()) throw new Error(`${field} is required`)
	return value.trim()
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
	if (memory.eventAt === null) return false
	return memory.eventAt >= window.from && memory.eventAt <= window.to
}

function nonNegativeNumber(value: number | undefined, fallback: number): number {
	return typeof value === "number" && Number.isFinite(value) ? Math.max(0, value) : fallback
}

import { getAppHandle, type AppHandle, type WorkingMemory, type WorkingMemoryListStatus, type WorkingMemoryStatus } from "../core/app-db"
import { normalizeEpochTimestampMs } from "../core/time"
import { formatLocalDateTime } from "$lib/local-datetime"
import { loadSettings } from "../core/settings"
import { llmString } from "../llm/strings"
import type { Settings } from "$lib/types/settings"
import { createMemoryStore } from "./factory"
import type { MemoryRecord, MemoryStore } from "./store"
import { randomUUID } from "node:crypto"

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
	action: "stored" | "ignored"
	memory: WorkingMemory | null
	reason?: string
	warning?: string
}

export interface WorkingMemoryItem {
	memoryId: string
	userId: string
	status: WorkingMemoryStatus
	eventAt: number
	eventAtLocal: string
	content: string | null
	createdAt: number
	updatedAt: number
}

export interface ListWorkingMemoriesInput {
	userId: string
	status?: WorkingMemoryListStatus
	from?: number
	to?: number
	limit?: number
}

export interface ListWorkingMemoriesResult {
	memories: WorkingMemoryItem[]
}

export interface UpdateWorkingMemoryInput {
	memoryId: string
	userId: string
	content?: string
	eventAt?: number
	status?: WorkingMemoryStatus
}

export interface UpdateWorkingMemoryResult {
	memory: WorkingMemoryItem
	warning?: string
}

export interface DeleteWorkingMemoryResult {
	memory: WorkingMemoryItem
	backendDeleted: boolean
	localDeleted: boolean
	warning?: string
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
	const content = optionalText(input.content)
	if (!content) {
		return { action: "ignored", memory: null, reason: "empty memory content" }
	}
	const noopReason = noopAutonomyStatusReason(content)
	if (noopReason) {
		return { action: "ignored", memory: null, reason: noopReason }
	}
	const userId = requiredText(input.userId, "userId")
	const eventAt = requiredTimestamp(input.eventAt, "eventAt")
	const now = deps.now ?? Date.now()
	const memoryStore = await resolveMemoryStore(deps)
	const app = deps.app ?? getAppHandle()

	let memoryId: string
	let warning: string | undefined
	try {
		const stored = await memoryStore.store({
			content,
			tags: uniqueStrings([...(input.tags ?? []), WORKING_MEMORY_TAG]),
			metadata: workingMemoryMetadata(input.metadata, eventAt),
		})
		memoryId = stored.id
	} catch (err) {
		memoryId = `wm-${randomUUID()}`
		warning = `Semantic memory store failed; kept memory in the local time index only: ${err instanceof Error ? err.message : String(err)}`
	}

	const memory = app.upsertWorkingMemory({
		memoryId,
		userId,
		eventAt,
		content,
	}, now)

	return { action: "stored", memory, warning }
}

export async function listWorkingMemories(
	input: ListWorkingMemoriesInput,
	deps: WorkingMemoryDeps = {},
): Promise<ListWorkingMemoriesResult> {
	const userId = requiredText(input.userId, "userId")
	const app = deps.app ?? getAppHandle()
	const memoryStore = await resolveMemoryStore(deps)
	const rows = app
		.listWorkingMemories(userId, input.status ?? "active", 500)
		.filter((row) => rowOverlapsBounds(row, input))
		.slice(0, boundedLimit(input.limit))
	const memories = await loadWorkingMemoryItems(memoryStore, rows)
	return { memories }
}

export async function updateWorkingMemory(
	input: UpdateWorkingMemoryInput,
	deps: WorkingMemoryDeps = {},
): Promise<UpdateWorkingMemoryResult> {
	const memoryId = requiredText(input.memoryId, "memoryId")
	const userId = requiredText(input.userId, "userId")
	const hasContent = Object.hasOwn(input, "content")
	const hasEventAt = Object.hasOwn(input, "eventAt")
	const hasStatus = Object.hasOwn(input, "status")
	if (!hasContent && !hasEventAt && !hasStatus) {
		throw new Error("At least one of content, eventAt, or status is required")
	}

	const app = deps.app ?? getAppHandle()
	const memoryStore = await resolveMemoryStore(deps)
	const now = deps.now ?? Date.now()
	requireOwnedWorkingMemory(app, memoryId, userId)
	const existingRecord = await tryGetMemoryRecord(memoryStore, memoryId)

	if (!hasContent) {
		const patch: Parameters<typeof app.updateWorkingMemory>[1] = {}
		if (input.status) patch.status = input.status
		if (hasEventAt) patch.eventAt = requiredTimestamp(input.eventAt, "eventAt")
		const updated = app.updateWorkingMemory(memoryId, patch, now)
		if (!updated) throw new Error(`Working memory ${memoryId} was not found`)
		return { memory: toWorkingMemoryItem(updated, existingRecord) }
	}

	const content = optionalText(input.content)
	if (!content) {
		const patch: Parameters<typeof app.updateWorkingMemory>[1] = {
			status: input.status ?? "resolved",
			content: "",
		}
		if (hasEventAt) patch.eventAt = requiredTimestamp(input.eventAt, "eventAt")
		const updated = app.updateWorkingMemory(memoryId, patch, now)
		if (!updated) throw new Error(`Working memory ${memoryId} was not found`)
		return { memory: toWorkingMemoryItem(updated, existingRecord) }
	}

	let updatedRecord: MemoryRecord | null = null
	let warning: string | undefined
	try {
		updatedRecord = await memoryStore.update(memoryId, { content })
		if (!updatedRecord) {
			warning = `Semantic memory ${memoryId} was not found; updated local working-memory row only.`
		}
	} catch (err) {
		warning = `Semantic memory ${memoryId} could not be updated; updated local working-memory row only: ${err instanceof Error ? err.message : String(err)}`
	}
	const patch: Parameters<typeof app.updateWorkingMemory>[1] = { content }
	if (input.status) patch.status = input.status
	if (hasEventAt) patch.eventAt = requiredTimestamp(input.eventAt, "eventAt")
	const updated = app.updateWorkingMemory(memoryId, patch, now)
	if (!updated) throw new Error(`Working memory ${memoryId} was not found`)
	return { memory: toWorkingMemoryItem(updated, updatedRecord ?? { content }), warning }
}

export async function resolveWorkingMemory(
	input: { memoryId: string; userId: string },
	deps: WorkingMemoryDeps = {},
): Promise<WorkingMemoryItem> {
	const memoryId = requiredText(input.memoryId, "memoryId")
	const userId = requiredText(input.userId, "userId")
	const app = deps.app ?? getAppHandle()
	const memoryStore = await resolveMemoryStore(deps)
	const existing = requireOwnedWorkingMemory(app, memoryId, userId)
	const record = await tryGetMemoryRecord(memoryStore, memoryId)
	const updated = app.updateWorkingMemory(existing.memoryId, { status: "resolved" }, deps.now ?? Date.now())
	if (!updated) throw new Error(`Working memory ${memoryId} was not found`)
	return toWorkingMemoryItem(updated, record)
}

export async function deleteWorkingMemory(
	input: { memoryId: string; userId: string },
	deps: WorkingMemoryDeps = {},
): Promise<DeleteWorkingMemoryResult> {
	const memoryId = requiredText(input.memoryId, "memoryId")
	const userId = requiredText(input.userId, "userId")
	const app = deps.app ?? getAppHandle()
	const memoryStore = await resolveMemoryStore(deps)
	const existing = requireOwnedWorkingMemory(app, memoryId, userId)
	const record = await tryGetMemoryRecord(memoryStore, memoryId)
	const memory = toWorkingMemoryItem(existing, record)
	let backendDeleted = true
	let warning: string | undefined
	try {
		await memoryStore.delete(memoryId)
	} catch (err) {
		// Deleting from the semantic backend should not strand the local
		// working-memory lifecycle. The resolved row keeps Clara from seeing
		// it as active context.
		backendDeleted = false
		warning = `Semantic memory ${memoryId} could not be deleted; deleted local working-memory row only: ${err instanceof Error ? err.message : String(err)}`
	}
	const localDeleted = app.deleteWorkingMemory(existing.memoryId)
	if (!localDeleted) throw new Error(`Working memory ${memoryId} was not found`)
	return {
		memory,
		backendDeleted,
		localDeleted,
		warning,
	}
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
		llmString("memory.time_relevant.heading"),
		llmString("memory.time_relevant.instructions"),
		"",
	]
	for (const { row, record } of records) {
		const line = llmString("memory.time_relevant.line", {
			memory_id: row.memoryId,
			event_at: formatLocalDateTime(row.eventAt),
			content: compactText(record.content),
		})
		lines.push(line)
	}

	return lines.length > 3 ? lines.join("\n") : null
}

async function loadWorkingMemoryItems(
	memoryStore: MemoryStore,
	rows: WorkingMemory[],
): Promise<WorkingMemoryItem[]> {
	const items: WorkingMemoryItem[] = []
	for (const row of rows) {
		const record = await tryGetMemoryRecord(memoryStore, row.memoryId)
		items.push(toWorkingMemoryItem(row, record))
	}
	return items
}

async function loadWorkingMemoryRecords(
	memoryStore: MemoryStore,
	rows: WorkingMemory[],
): Promise<Array<{ row: WorkingMemory; record: MemoryRecord }>> {
	const records: Array<{ row: WorkingMemory; record: MemoryRecord }> = []
	for (const row of rows) {
		const record = await tryGetMemoryRecord(memoryStore, row.memoryId)
			?? localWorkingMemoryRecord(row)
		if (!record?.content?.trim()) continue
		records.push({ row, record })
	}
	return records
}

function toWorkingMemoryItem(row: WorkingMemory, record: Pick<MemoryRecord, "content"> | null | undefined): WorkingMemoryItem {
	const content = record?.content?.trim() || row.content.trim()
	return {
		memoryId: row.memoryId,
		userId: row.userId,
		status: row.status,
		eventAt: row.eventAt,
		eventAtLocal: formatLocalDateTime(row.eventAt),
		content: content ? compactText(content) : null,
		createdAt: row.createdAt,
		updatedAt: row.updatedAt,
	}
}

async function tryGetMemoryRecord(memoryStore: MemoryStore, memoryId: string): Promise<MemoryRecord | null> {
	try {
		return await memoryStore.get(memoryId)
	} catch {
		return null
	}
}

function localWorkingMemoryRecord(row: WorkingMemory): MemoryRecord | null {
	return row.content.trim() ? { id: row.memoryId, content: row.content } : null
}

function requireOwnedWorkingMemory(app: AppHandle, memoryId: string, userId: string): WorkingMemory {
	const memory = app.getWorkingMemory(memoryId)
	if (!memory) throw new Error(`Working memory ${memoryId} was not found`)
	if (memory.userId !== userId) throw new Error(`Working memory ${memoryId} does not belong to the current user`)
	return memory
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
		event_at_local: formatLocalDateTime(eventAt),
	}
}

function optionalText(value: string | null | undefined): string | null {
	if (typeof value !== "string") return null
	const trimmed = value.trim()
	return trimmed ? trimmed : null
}

function requiredText(value: string, field: string): string {
	if (typeof value !== "string" || !value.trim()) throw new Error(`${field} is required`)
	return value.trim()
}

function requiredTimestamp(value: number | null | undefined, field: string): number {
	if (value === undefined || value === null) throw new Error(`${field} is required`)
	return normalizeEpochTimestampMs(value, field)
}

function uniqueStrings(values: string[]): string[] {
	return [...new Set(values.map((value) => value.trim()).filter(Boolean))]
}

function compactText(value: string): string {
	return value.replace(/\s+/g, " ").trim()
}

function boundedLimit(value: number | undefined): number {
	if (value === undefined) return 25
	if (!Number.isFinite(value)) return 25
	return Math.max(1, Math.min(100, Math.floor(value)))
}

function rowOverlapsBounds(row: WorkingMemory, input: Pick<ListWorkingMemoriesInput, "from" | "to">): boolean {
	if (input.from !== undefined && row.eventAt < requiredTimestamp(input.from, "from")) return false
	if (input.to !== undefined && row.eventAt > requiredTimestamp(input.to, "to")) return false
	return true
}

function noopAutonomyStatusReason(content: string): string | null {
	const normalized = compactText(content).toLowerCase()
	if (
		normalized.includes("autonomy check")
		&& (
			normalized.includes("no action")
			|| normalized.includes("nothing to do")
			|| normalized.includes("no user notification")
			|| normalized.includes("no message")
		)
	) {
		return llmString("tool_results.memory.ignored_noop_autonomy")
	}
	return null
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
	return memory.eventAt >= window.from && memory.eventAt <= window.to
}

function nonNegativeNumber(value: number | undefined, fallback: number): number {
	return typeof value === "number" && Number.isFinite(value) ? Math.max(0, value) : fallback
}

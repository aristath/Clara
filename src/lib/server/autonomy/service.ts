import pg from "pg"
import { beginAgentWork, isAgentBusy as defaultIsAgentBusy } from "../core/agent-busy"
import type { AppHandle } from "../core/app-db"
import { identityPaths, loadIdentity, type Identity } from "../core/identity"
import { SHARED_MEMORY_USER_ID } from "../core/paths"
import { loadSettings } from "../core/settings"
import { DEFAULT_USER_ID, runWithUserContext } from "../core/users"
import { expandSettings } from "../core/workspace"
import { normalizeAutonomySettings, type AutonomyKind } from "$lib/autonomy-settings"
import { errorMessage, isAbortError } from "$lib/errors"
import { formatLocalDateTime } from "$lib/local-datetime"
import { createLLMClient } from "../integrations/llm"
import { getOrCreatePool } from "../integrations/mcp-pool"
import { listSkills } from "../instructions/skills"
import { llmString } from "../llm/strings"
import { createMemoryStore } from "../memory/factory"
import { normalizeMem0Config, normalizedVectorStoreConfig, pgClientConfig } from "../memory/mem0/config"
import { formatWorkingMemoryContext } from "../memory/working-memory"
import type { MemoryStore } from "../memory/store"
import { streamWithTools } from "../llm/tool-loop"
import { emitActivity } from "../observability/activity"
import { startRunLog, type RunLogger, type StepLogFields, type StepLogFn } from "../observability/run-logs"
import type { Settings } from "$lib/types/settings"

const AUTONOMY_MAX_TOOL_ROUNDS = 8

export interface AutonomyTickResult {
	ran: boolean
	response: string | null
}

export interface AutonomyTickOptions {
	kind?: AutonomyKind
	app?: AppHandle
	memoryStore?: MemoryStore
	now?: number
	userId?: string
	identity?: Identity
	settings?: Settings
	logger?: RunLogger | null
	isAgentBusy?: () => boolean
	runTurn?: (input: AutonomyTurnInput) => Promise<string>
}

let autonomyTimers: Partial<Record<AutonomyKind, ReturnType<typeof setInterval>>> = {}
let autonomyTimerIntervals: Partial<Record<AutonomyKind, number>> = {}
let autonomyStarted = false
let tickInProgress: Promise<void> | null = null
let activeAutonomy: { controller: AbortController; reason: string | null; kind: AutonomyKind } | null = null

export async function runAutonomyTick(options: AutonomyTickOptions = {}): Promise<AutonomyTickResult> {
	const kind = options.kind ?? "generic"
	const now = options.now ?? Date.now()
	const userId = options.userId ?? DEFAULT_USER_ID
	const settings = expandSettings(options.settings ?? (await loadSettings()))
	const autonomy = normalizeAutonomySettings(settings.autonomy)
	const momentSettings = autonomy[kind]

	if (!momentSettings.enabled) {
		return { ran: false, response: null }
	}

	const isBusy = options.isAgentBusy ?? (() => defaultIsAgentBusy({ now, recentChatBusyMs: momentSettings.minIdleMs }))
	if (isBusy()) {
		return { ran: false, response: null }
	}

	if (!options.runTurn && !settings.defaultModel) {
		return { ran: false, response: null }
	}

	const context = await loadAutonomyContext({ app: options.app, userId, settings, now, options, kind })
	if (kind === "user" && !context.hasUserRelevantContext) {
		return { ran: false, response: null }
	}
	const identity = options.identity ?? (await loadIdentity())

	const logger = options.logger === undefined
		? startRunLog(`autonomy:${kind}`, `Autonomy: ${autonomyKindLabel(kind)}`)
		: options.logger
	const finishWork = beginAgentWork("autonomy", `autonomy:${kind}:${userId}`, now)
	const controller = new AbortController()
	activeAutonomy = { controller, reason: null, kind }
	let status: "done" | "error" | "cancelled" = "done"
	try {
		emitAutonomyActivity(kind, "started", { scope: "autonomy", userId, runId: logger?.runId })
		const response = await runWithUserContext(userId, async () => {
			const prompt = buildAutonomyPrompt({ userId, context: context.text, now, identity, kind })
			logAutonomy(logger, "user_prompt", prompt)
			const runTurn = options.runTurn ?? ((input: AutonomyTurnInput) => runModelAutonomyTurn(input, settings))
			return runTurn({
				kind,
				userId,
				prompt,
				now,
				signal: controller.signal,
				logFn: autonomyLogFn(logger),
			})
		})
		if (controller.signal.aborted) {
			status = "cancelled"
			const reason = autonomyInterruptReason()
			logAutonomy(logger, "step_cancelled", reason)
			emitAutonomyActivity(kind, "cancelled", { scope: "autonomy", userId, runId: logger?.runId, reason })
			return { ran: true, response: null }
		}
		emitAutonomyActivity(kind, "finished", { scope: "autonomy", userId, runId: logger?.runId })
		return { ran: true, response }
	} catch (err) {
		if (controller.signal.aborted || isAbortError(err)) {
			status = "cancelled"
			const reason = autonomyInterruptReason(err)
			logAutonomy(logger, "step_cancelled", reason)
			emitAutonomyActivity(kind, "cancelled", { scope: "autonomy", userId, runId: logger?.runId, reason })
			return { ran: true, response: null }
		}
		status = "error"
		const message = errorMessage(err)
		logAutonomy(logger, "step_error", message)
		emitAutonomyActivity(kind, "error", { scope: "autonomy", userId, runId: logger?.runId, error: message })
		throw err
	} finally {
		if (activeAutonomy?.controller === controller) activeAutonomy = null
		finishWork()
		await finishAutonomyLog(logger, status)
	}
}

export function interruptAutonomy(reason = "Autonomy interrupted"): boolean {
	if (!activeAutonomy || activeAutonomy.controller.signal.aborted) return false
	activeAutonomy.reason = reason
	activeAutonomy.controller.abort()
	return true
}

function autonomyInterruptReason(err?: unknown): string {
	return activeAutonomy?.reason ?? (err === undefined ? "Autonomy interrupted" : errorMessage(err, "Autonomy interrupted"))
}

export function startAutonomy(): void {
	if (autonomyStarted) return
	autonomyStarted = true
	void startAutonomyTimers().catch((error: unknown) => {
		console.error("Autonomy startup failed:", error instanceof Error ? error.message : String(error))
		autonomyStarted = false
	})
}

export async function reloadAutonomyTimers(): Promise<void> {
	if (!autonomyStarted) return
	await startAutonomyTimers()
}

async function startAutonomyTimers(): Promise<void> {
	const settings = expandSettings(await loadSettings())
	const autonomy = normalizeAutonomySettings(settings.autonomy)
	for (const kind of ["generic", "user"] as const) {
		const momentSettings = autonomy[kind]
		if (!momentSettings.enabled) {
			stopAutonomyTimer(kind)
			continue
		}
		if (autonomyTimers[kind] && autonomyTimerIntervals[kind] === momentSettings.intervalMs) continue
		stopAutonomyTimer(kind)
		startAutonomyTimer(kind, momentSettings.intervalMs)
	}
}

function startAutonomyTimer(kind: AutonomyKind, intervalMs: number): void {
	const tick = () => {
		if (tickInProgress) {
			return
		}
		tickInProgress = runAutonomyTick({ kind })
			.then(() => undefined)
			.catch((error: unknown) => {
				console.error(`${autonomyKindLabel(kind)} autonomy tick failed:`, error instanceof Error ? error.message : String(error))
			})
			.finally(() => {
				tickInProgress = null
			})
	}
	autonomyTimers[kind] = setInterval(tick, intervalMs)
	autonomyTimerIntervals[kind] = intervalMs
	autonomyTimers[kind]?.unref?.()
}

function stopAutonomyTimer(kind: AutonomyKind): void {
	const timer = autonomyTimers[kind]
	if (timer) clearInterval(timer)
	delete autonomyTimers[kind]
	delete autonomyTimerIntervals[kind]
}

export function stopAutonomyForTests(): void {
	for (const kind of ["generic", "user"] as const) {
		stopAutonomyTimer(kind)
	}
	autonomyTimers = {}
	autonomyTimerIntervals = {}
	autonomyStarted = false
	tickInProgress = null
	activeAutonomy = null
}

async function resolveMemoryStore(options: AutonomyTickOptions, settings: Settings): Promise<MemoryStore> {
	if (options.memoryStore) return options.memoryStore
	return createMemoryStore(settings)
}

export interface AutonomyTurnInput {
	kind: AutonomyKind
	userId: string
	prompt: string
	now: number
	signal: AbortSignal
	logFn?: StepLogFn
}

interface AutonomyContext {
	text: string
	hasUserRelevantContext: boolean
}

async function loadAutonomyContext(input: {
	app?: AppHandle
	userId: string
	settings: Settings
	now: number
	options: AutonomyTickOptions
	kind: AutonomyKind
}): Promise<AutonomyContext> {
	if (input.kind === "generic") {
		const seedText = await pickAutonomySeed(input.settings).catch(() => "")
		return {
			text: seedText ? `From your memory:\n\n${seedText}` : "",
			hasUserRelevantContext: false,
		}
	}
	const workingMemory = await loadAutonomyWorkingMemory(input)
	const sections = [
		workingMemory,
	].filter((section): section is string => Boolean(section?.trim()))
	return {
		text: sections.join("\n\n") || llmString("autonomy.user.no_relevant_context"),
		hasUserRelevantContext: sections.length > 0,
	}
}

interface SeedRow {
	id: string
	payload: Record<string, unknown>
}

const SEED_SAMPLE_SIZE = 200
const SEED_SALIENCE_FLOOR = 0.05
const SEED_NEIGHBOR_PROBABILITY = 0.3
const SEED_SECOND_NEIGHBOR_PROBABILITY = 0.1

async function pickAutonomySeed(settings: Settings): Promise<string> {
	const mem0Config = normalizeMem0Config(settings)
	const vectorConfig = normalizedVectorStoreConfig(mem0Config)
	const clientConfig = pgClientConfig(vectorConfig)
	const tableName = pgSeedIdentifier(mem0Config.collectionName)
	const client = new pg.Client(clientConfig)
	try {
		await client.connect()
		const result = await client.query<SeedRow>(`
			SELECT id::text AS id, payload
			FROM ${tableName}
			WHERE payload->>'user_id' = $1
			ORDER BY random()
			LIMIT ${SEED_SAMPLE_SIZE}
		`, [mem0Config.userId])
		if (result.rows.length === 0) return ""
		const primary = weightedPick(result.rows)
		if (!primary) return ""
		const seeds: string[] = []
		const used = new Set<string>([primary.id])
		const primaryContent = seedContentOf(primary)
		if (primaryContent) seeds.push(primaryContent)
		if (Math.random() < SEED_NEIGHBOR_PROBABILITY) {
			const neighbor = pickSeedNeighbor(result.rows, primary, used)
			if (neighbor) {
				used.add(neighbor.id)
				const text = seedContentOf(neighbor)
				if (text) seeds.push(text)
				if (Math.random() < SEED_SECOND_NEIGHBOR_PROBABILITY / SEED_NEIGHBOR_PROBABILITY) {
					const second = pickSeedNeighbor(result.rows, primary, used)
					if (second) {
						used.add(second.id)
						const more = seedContentOf(second)
						if (more) seeds.push(more)
					}
				}
			}
		}
		return seeds.join("\n\n")
	} finally {
		await client.end().catch(() => undefined)
	}
}

function pgSeedIdentifier(name: string): string {
	if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) throw new Error(`Invalid pgvector collection name: ${name}`)
	return `"${name.toLowerCase()}"`
}

function weightedPick(rows: SeedRow[]): SeedRow | null {
	if (rows.length === 0) return null
	const weights = rows.map(seedWeightOf)
	const total = weights.reduce((sum, w) => sum + w, 0)
	if (total <= 0) return null
	let r = Math.random() * total
	for (let i = 0; i < rows.length; i++) {
		r -= weights[i]
		if (r <= 0) return rows[i]
	}
	return rows[rows.length - 1]
}

function pickSeedNeighbor(rows: SeedRow[], primary: SeedRow, exclude: Set<string>): SeedRow | null {
	const primaryTags = new Set(seedTagsOf(primary))
	if (primaryTags.size === 0) return null
	const candidates = rows.filter(row => {
		if (exclude.has(row.id)) return false
		const tags = seedTagsOf(row)
		return tags.some(tag => primaryTags.has(tag))
	})
	return weightedPick(candidates)
}

function seedWeightOf(row: SeedRow): number {
	const raw = row.payload?.salience
	const value = typeof raw === "number" ? raw : typeof raw === "string" ? Number(raw) : NaN
	const salience = Number.isFinite(value) && value >= 0 ? value : 0.1
	return salience + SEED_SALIENCE_FLOOR
}

function seedContentOf(row: SeedRow): string {
	const data = row.payload?.data
	return typeof data === "string" ? data.trim() : ""
}

function seedTagsOf(row: SeedRow): string[] {
	const tags = row.payload?.tags
	if (!Array.isArray(tags)) return []
	return tags.filter((tag): tag is string => typeof tag === "string")
}

async function loadAutonomyWorkingMemory(input: {
	app?: AppHandle
	userId: string
	settings: Settings
	now: number
	options: AutonomyTickOptions
	kind: AutonomyKind
}): Promise<string | null> {
	try {
		const memoryStore = await resolveMemoryStore(input.options, input.settings)
		return await formatWorkingMemoryContext(SHARED_MEMORY_USER_ID, {
			app: input.app,
			memoryStore,
			now: input.now,
			settings: input.settings,
		})
	} catch {
		if (input.kind === "generic") return llmString("autonomy.memory_unavailable")
		if (input.kind === "user") return null
		return llmString("autonomy.memory_unavailable")
	}
}

function buildAutonomyPrompt(input: {
	userId: string
	context: string
	identity: Identity
	now: number
	kind: AutonomyKind
}): string {
	const promptKey = input.kind === "user" ? "autonomy.user.prompt" : "autonomy.generic.prompt"
	const parts = [llmString(promptKey, {
		current_time: formatLocalDateTime(input.now),
		user_id: input.userId,
		context: input.context,
	})]
	const identityContext = formatIdentityContext(input.identity)
	if (identityContext) parts.push("", identityContext)
	return parts.join("\n")
}

async function runModelAutonomyTurn(input: AutonomyTurnInput, settings: Settings): Promise<string> {
	if (!settings.defaultModel) throw new Error("No model selected — configure one in settings")
	const client = createLLMClient(settings.llmBaseUrl, settings.llmApiKey)
	const mcpHandles = await getOrCreatePool(settings.mcpServers ?? [])
	const skills = await listSkills()
	let response = ""
	const systemPrompt = input.kind === "user"
		? llmString("autonomy.user.system_prompt")
		: llmString("autonomy.generic.system_prompt")
	for await (const chunk of streamWithTools(client, settings.defaultModel, input.prompt, mcpHandles, {
		workspace: settings.workspace,
		toolCtx: { skills: skills.length > 0 ? skills : undefined },
		toolPermissionScope: { profile: "autonomy", settings },
		runMode: "fast",
		maxToolRounds: AUTONOMY_MAX_TOOL_ROUNDS,
		logFn: input.logFn,
		signal: input.signal,
		systemPrompt,
	})) {
		if (chunk.kind === "done") response = chunk.result
	}
	return response.trim()
}

function autonomyKindLabel(kind: AutonomyKind): string {
	return kind === "user" ? "User" : "Generic"
}

function emitAutonomyActivity(
	kind: AutonomyKind,
	event: "started" | "finished" | "cancelled" | "error",
	payload: Record<string, unknown>,
): void {
	emitActivity({ ...payload, type: `autonomy.${event}`, kind })
}

function autonomyLogFn(logger: RunLogger | null): StepLogFn | undefined {
	if (!logger) return undefined
	return (eventType, toolName, content) => {
		writeAutonomyLog(logger, {
			eventType,
			stepId: "turn",
			stepLabel: "Autonomy",
			toolName,
			content,
		})
	}
}

function logAutonomy(logger: RunLogger | null, eventType: string, content: string): void {
	writeAutonomyLog(logger, {
		eventType,
		stepId: "turn",
		stepLabel: "Autonomy",
		content,
	})
}

function writeAutonomyLog(logger: RunLogger | null, fields: StepLogFields): void {
	if (!logger) return
	try {
		logger.log(fields)
	} catch (err) {
		console.error("Autonomy log write failed:", err instanceof Error ? err.message : String(err))
	}
}

async function finishAutonomyLog(logger: RunLogger | null, status: "done" | "error" | "cancelled"): Promise<void> {
	if (!logger) return
	try {
		await logger.finish(status)
	} catch (err) {
		console.error("Autonomy log finalization failed:", err instanceof Error ? err.message : String(err))
	}
}

function formatIdentityContext(identity: Identity): string | null {
	const parts: string[] = []
	const paths = identityPaths()
	if (identity.soul.trim()) {
		parts.push(`${llmString("identity.soul_header", { path: paths.soul })}\n\n${identity.soul.trim()}`)
	}
	if (identity.user.trim()) {
		parts.push(`${llmString("identity.user_header", { path: paths.user })}\n\n${identity.user.trim()}`)
	}
	return parts.length > 0 ? parts.join("\n\n") : null
}

import { spawn } from "node:child_process"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { randomUUID } from "node:crypto"
import { coreSoul, soulView, type SoulDefinition, type SoulVoice, type SoulView } from "@clara/shared"
import { appRoot } from "../core/app-root"
import { loadDeviceSettings } from "../core/settings"
import { readIdentity, saveSoulDefinition, IdentityConflictError } from "../core/identity"
import { proposedSoul, soulChanges } from "./proposal"
import { CLARA_SCOPE_ID } from "../core/paths"
import { currentUserId, loadProfiles, runWithUserContext } from "../core/users"
import { createLLMClient } from "../integrations/llm"
import { resolveAgent } from "../instructions/agents"
import { createLoopProtectedChatCompletion } from "../llm/loop-protected-chat"
import { emitActivity } from "../observability/activity"
import { startRunLog, type RunLogger } from "../observability/run-logs"

/**
 * Soul update — core in-process job (port of the former `soul-update` task).
 *
 * Once a day at 03:00 (or manually via `scripts/run-soul-update.mjs`), if
 * enough unprocessed user reactions have accumulated (>= 100), the pipeline:
 *
 *   1. counts pending reactions (threshold gate)
 *   2. fetches up to 200 pending reactions with context
 *   3. summarizes patterns (LLM)
 *   4. judges whether a SOUL change is warranted (LLM, `CHANGE_WARRANTED:` gate)
 *   5. asks MAGI whether the brief is worth acting on (`CONSENSUS: approve` gate)
 *   6. iterates SOUL drafts (<= 5) until MAGI reviews reach `TALLY: 3/3`
 *   7. saves the approved draft via the versioned identity store + read-back verify
 *
 * Reactions are marked processed on every *processed* terminal path
 * (no-change, magi-rejected, not-approved, updated) — never on below-threshold.
 *
 * Identity uses the owning profile's immutable Markdown revisions, exactly as chat does.
 */

const SOUL_UPDATE_THRESHOLD = 100
const SOUL_UPDATE_FETCH_LIMIT = 200
const SOUL_UPDATE_MAX_DRAFT_ITERATIONS = 5
const SOUL_UPDATE_TOTAL_TIMEOUT_MS = 3600_000
const REACTIONS_SCRIPT_TIMEOUT_MS = 300_000
const SOUL_UPDATE_HOUR = 3
const MAGI_AGENT_ID = "magi"

export type SoulUpdateTrigger = "schedule" | "manual"

export type SoulUpdateResult =
	| { status: "below-threshold" }
	| { status: "no-change"; reason: string; reactions: number }
	| { status: "magi-rejected"; reactions: number }
	| { status: "not-approved"; iterations: number; reactions: number }
	| { status: "updated"; version: number; reactions: number }
	| { status: "identity-changed"; reactions: number }

interface PipelineDeps {
	model: string
	client: ReturnType<typeof createLLMClient>
	signal: AbortSignal
	logger: RunLogger
}

/**
 * Run the soul update pipeline once. Resolves with a terminal result;
 * throws on infrastructure failure (LLM errors, missing identity, write
 * verification failure, timeout).
 */
export async function runSoulUpdate(
	trigger: SoulUpdateTrigger = "manual",
	signal?: AbortSignal,
	userId = currentUserId(),
): Promise<SoulUpdateResult> {
	const voice: SoulVoice = userId === CLARA_SCOPE_ID ? "subconscious" : "front"
	return runWithUserContext(userId, async () => {
		const logger = startRunLog("soul-update", "Soul update", randomUUID())
		emitActivity({ type: "soul_update.started", scope: "soul", trigger, userId })
		try {
			const result = await runPipelineWithTimeout(logger, voice, signal)
			emitActivity({ type: "soul_update.finished", scope: "soul", trigger, userId, ...result })
			await logger.finish("done")
			return result
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error)
			emitActivity({ type: "soul_update.error", scope: "soul", trigger, userId, error: message })
			await logger.finish("error")
			throw error
		}
	})
}

async function runPipelineWithTimeout(
	logger: RunLogger,
	voice: SoulVoice,
	signal?: AbortSignal,
): Promise<SoulUpdateResult> {
	const controller = new AbortController()
	const timeout = setTimeout(() => controller.abort(new Error("Soul update timed out")), SOUL_UPDATE_TOTAL_TIMEOUT_MS)
	try {
		return await executePipeline(
			signal ? AbortSignal.any([controller.signal, signal]) : controller.signal,
			logger,
			voice,
		)
	} finally {
		clearTimeout(timeout)
	}
}

async function executePipeline(signal: AbortSignal, logger: RunLogger, voice: SoulVoice): Promise<SoulUpdateResult> {
	// 1. Threshold gate
	const gate = (await runReactionsScript(
		["count", "--threshold", String(SOUL_UPDATE_THRESHOLD)],
		undefined,
		signal,
	)) as {
		count?: number
	}[]
	if (!Array.isArray(gate) || gate.length === 0) return { status: "below-threshold" }
	logStep(logger, "count", "Threshold met", `${gate[0]?.count ?? "?"} pending reactions`)

	// 2. Fetch pending reactions with context
	const reactions = (await runReactionsScript(
		["list", "--limit", String(SOUL_UPDATE_FETCH_LIMIT)],
		undefined,
		signal,
	)) as unknown[]
	if (!Array.isArray(reactions) || reactions.length === 0) {
		throw new Error("Reaction gate passed but no reactions were fetched")
	}

	// 3. Read the current soul from the live identity store
	const original = readIdentity("soul")
	if (!original) throw new Error("No SOUL identity content — cannot update")
	const currentView = soulView(original.soulDefinition ?? coreSoul(original.content), voice)
	if (!Object.values(currentView.modules).some((content) => content.trim()))
		throw new Error("No SOUL identity content — cannot update")
	const soul = JSON.stringify(currentView, null, 2)

	// 4. LLM client + model from device settings
	const settings = readSoulDeviceSettings()
	const deps: PipelineDeps = {
		model: settings.model,
		client: createLLMClient(settings.baseUrl, settings.apiKey),
		signal,
		logger,
	}

	// 5. Summarize reaction patterns
	const summaries = await llmStep(deps, "summarize.md", { reactions })

	// 6. Judge: is a change warranted?
	const judgment = await llmStep(deps, "judge.md", { summaries, soul })
	if (!judgment.trimStart().startsWith("CHANGE_WARRANTED:")) {
		const reason =
			judgment.replace(/^NO_CHANGE_WARRANTED:\s*/i, "").trim() ||
			judgment.trim().replace(/^CHANGE_WARRANTED:\s*/i, "")
		await markReactionsProcessed(reactions, signal)
		return { status: "no-change", reason, reactions: reactions.length }
	}

	// 7. MAGI brief gate
	const magiBriefVerdict = await magiStep(deps, "magi-brief.md", { summaries, brief: judgment, soul })
	if (!magiBriefVerdict.includes("CONSENSUS: approve")) {
		await markReactionsProcessed(reactions, signal)
		return { status: "magi-rejected", reactions: reactions.length }
	}

	// 8. Draft loop: <= 5 iterations until MAGI review reaches TALLY: 3/3
	let currentDraft = ""
	let proposedDefinition: SoulDefinition | undefined
	let magiFeedback = ""
	let approved = false
	let iterations = 0
	for (let i = 0; i < SOUL_UPDATE_MAX_DRAFT_ITERATIONS; i += 1) {
		iterations = i + 1
		currentDraft = await llmStep(deps, "draft-soul.md", {
			brief: judgment,
			soul,
			magi_feedback: magiFeedback,
			previous_draft: currentDraft,
			output_format: `Output ONLY a complete JSON object with "modules" (every logical filename and its complete Markdown text, including unchanged and unused modules in your supplied identity) and "compositions" (the complete ordered ${Object.keys(currentView.compositions).join(", ")} lists). No code fences. Preserve all text and lists outside the intended change. SOUL-CORE.md must remain in every list. Only your own voice's modules are available; never supply physical -SUBCONSCIOUS filenames or another voice's lists.`,
		})
		try {
			const draft = JSON.parse(currentDraft) as SoulView
			if (!draft.modules || !draft.compositions) throw new Error("Provide complete modules and compositions")
			const removed = Object.fromEntries(
				Object.keys(currentView.modules)
					.filter((name) => !Object.hasOwn(draft.modules, name))
					.map((name) => [name, null]),
			)
			proposedDefinition = proposedSoul(
				original,
				{
					modules: { ...removed, ...draft.modules },
					compositions: draft.compositions,
				},
				voice,
			)
		} catch (error) {
			magiFeedback = `The draft could not be reviewed: ${error instanceof Error ? error.message : String(error)}. Return the complete valid JSON definition.`
			continue
		}
		const magiReview = await magiStep(deps, "magi-review.md", {
			brief: judgment,
			soul,
			draft: currentDraft,
			summaries,
			changes: proposedDefinition
				? soulChanges(currentView, soulView(proposedDefinition, voice))
				: "SOUL document replacement",
		})
		if (magiReview.includes("TALLY: 3/3")) {
			approved = true
			break
		}
		magiFeedback = magiReview
	}
	if (!approved) {
		await markReactionsProcessed(reactions, signal)
		return { status: "not-approved", iterations, reactions: reactions.length }
	}

	// 9. Persist via the versioned identity store + read-back verify
	signal.throwIfAborted()
	let version: number
	try {
		version = saveSoulDefinition(proposedDefinition!, original.version).version
	} catch (error) {
		if (!(error instanceof IdentityConflictError)) throw error
		// The draft is already in the run log. Reactions stay pending for another review.
		return { status: "identity-changed", reactions: reactions.length }
	}
	const verified = JSON.stringify(readIdentity("soul")?.soulDefinition) === JSON.stringify(proposedDefinition)
	if (!verified) throw new Error("SOUL update write verification failed")

	// 10. Mark reactions processed
	await markReactionsProcessed(reactions, signal)
	return { status: "updated", version, reactions: reactions.length }
}

// ---------------------------------------------------------------------------
// Device settings (read straight from the app DB so the manual script works
// under plain Node without the $lib module alias)
// ---------------------------------------------------------------------------

export interface SoulDeviceSettings {
	model: string
	baseUrl?: string
	apiKey?: string
	soulUpdate?: { enabled?: boolean }
}

export function readSoulDeviceSettings(): SoulDeviceSettings {
	const settings = loadDeviceSettings()
	const model = settings.defaultModel
	if (!model) throw new Error("No default model configured — cannot run soul update")
	return {
		model,
		baseUrl: settings.llmBaseUrl,
		apiKey: settings.llmApiKey,
		soulUpdate: settings.soulUpdate,
	}
}

/** Absent = enabled. Only an explicit `soulUpdate.enabled === false` disables the job. */
export function isSoulUpdateEnabled(settings: { soulUpdate?: { enabled?: boolean } } = {}): boolean {
	return settings.soulUpdate?.enabled !== false
}

// ---------------------------------------------------------------------------
// LLM steps (plain completion for prompts; MAGI routed through the agent
// definition, mirroring chat's sub-agent runner)
// ---------------------------------------------------------------------------

/** Render a prompt file from data/soul, substituting every {{key}} occurrence. */
export function renderPrompt(file: string, context: Record<string, unknown>): string {
	const content = readFileSync(join(appRoot(), "data", "soul", file), "utf8")
	return content.replace(/\{\{([a-zA-Z0-9_.-]+)\}\}/g, (placeholder, key: string) => {
		if (!Object.hasOwn(context, key)) return placeholder
		const value = context[key]
		return typeof value === "string" ? value : JSON.stringify(value)
	})
}

async function llmStep(deps: PipelineDeps, file: string, context: Record<string, unknown>): Promise<string> {
	const prompt = renderPrompt(file, context)
	logStep(deps.logger, file, "Prompt", prompt)
	const text = await complete(deps, prompt)
	logStep(deps.logger, file, "Response", text)
	return text
}

async function magiStep(deps: PipelineDeps, file: string, context: Record<string, unknown>): Promise<string> {
	const agent = await resolveAgent(MAGI_AGENT_ID)
	if (!agent) throw new Error(`MAGI agent "${MAGI_AGENT_ID}" not found`)
	const prompt = renderPrompt(file, context)
	logStep(deps.logger, `${file} (magi)`, "Prompt", prompt)
	const text = await complete(deps, prompt, {
		systemPrompt: agent.systemPrompt,
		temperature: agent.temperature,
	})
	logStep(deps.logger, `${file} (magi)`, "Response", text)
	return text
}

async function complete(
	deps: PipelineDeps,
	prompt: string,
	extra?: { systemPrompt: string; temperature?: number },
): Promise<string> {
	const result = await createLoopProtectedChatCompletion(
		deps.client,
		{
			model: deps.model,
			messages: extra
				? [
						{ role: "system", content: extra.systemPrompt },
						{ role: "user", content: prompt },
					]
				: [{ role: "user", content: prompt }],
			...(extra?.temperature !== undefined ? { temperature: extra.temperature } : {}),
		},
		{ signal: deps.signal },
	)
	const text = result.choices[0]?.message?.content?.trim() ?? ""
	if (!text) throw new Error("Soul update LLM step produced no output")
	return text
}

// ---------------------------------------------------------------------------
// Reaction store access via scripts/soul-reactions.mjs (reads profile-owned
// conversation files — same CLI surface the old task used)
// ---------------------------------------------------------------------------

function runReactionsScript(args: string[], stdin?: string, signal?: AbortSignal): Promise<unknown> {
	return new Promise((resolve, reject) => {
		const child = spawn(
			process.execPath,
			[join(appRoot(), "scripts", "soul-reactions.mjs"), ...args, "--user", currentUserId()],
			{ signal },
		)
		let stdout = ""
		let stderr = ""
		const timer = setTimeout(() => child.kill("SIGKILL"), REACTIONS_SCRIPT_TIMEOUT_MS)
		child.stdout.on("data", (chunk: Buffer) => {
			stdout += chunk.toString("utf8")
		})
		child.stderr.on("data", (chunk: Buffer) => {
			stderr += chunk.toString("utf8")
		})
		if (stdin !== undefined) child.stdin.write(stdin)
		child.stdin.end()
		child.on("error", (error: Error) => {
			clearTimeout(timer)
			reject(new Error(`soul-reactions "${args[0]}" failed: ${error.message}`))
		})
		child.on("close", (code: number | null) => {
			clearTimeout(timer)
			if (code !== 0) {
				reject(
					new Error(`soul-reactions "${args[0]}" exited with code ${code}: ${stderr.trim() || "no output"}`),
				)
				return
			}
			try {
				resolve(JSON.parse(stdout))
			} catch {
				reject(new Error(`soul-reactions "${args[0]}" returned invalid JSON`))
			}
		})
	})
}

async function markReactionsProcessed(reactions: unknown[], signal?: AbortSignal): Promise<void> {
	const result = (await runReactionsScript(["mark"], JSON.stringify(reactions), signal)) as { ok?: boolean } | null
	if (result?.ok !== true) throw new Error("Failed to mark reactions as processed")
}

// ---------------------------------------------------------------------------
// Step logging + activity
// ---------------------------------------------------------------------------

function logStep(logger: RunLogger, stepId: string, stepLabel: string, content: string): void {
	try {
		logger.log({ eventType: "soul_update_step", stepId, stepLabel, content })
	} catch {
		// logging must never break the pipeline
	}
}

// ---------------------------------------------------------------------------
// Daily timer (03:00 local, re-armed after every run, unref'd)
// ---------------------------------------------------------------------------

let pendingTimer: ReturnType<typeof setTimeout> | null = null
let inFlight = false
let schedulerStarted = false
let scheduledController: AbortController | null = null
let scheduledRun: Promise<void> | null = null

export async function runScheduledSoulUpdates(signal?: AbortSignal): Promise<void> {
	const users = new Set((await loadProfiles()).map((profile) => profile.id))
	for (const userId of users) {
		if (signal?.aborted) break
		try {
			await runSoulUpdate("schedule", signal, userId)
		} catch (error) {
			console.error(`[soul-update] ${userId}:`, error instanceof Error ? error.message : String(error))
		}
	}
}

export function startSoulUpdate(): void {
	if (schedulerStarted) return
	schedulerStarted = true
	pendingTimer = scheduleNextRun()
}

export async function stopSoulUpdate(): Promise<void> {
	schedulerStarted = false
	scheduledController?.abort()
	if (pendingTimer) {
		clearTimeout(pendingTimer)
		pendingTimer = null
	}
	await scheduledRun?.catch(() => undefined)
}

export function msUntilNextRun(now: Date = new Date()): number {
	const next = new Date(now)
	next.setHours(SOUL_UPDATE_HOUR, 0, 0, 0)
	if (next.getTime() <= now.getTime()) next.setDate(next.getDate() + 1)
	return next.getTime() - now.getTime()
}

function scheduleNextRun(): ReturnType<typeof setTimeout> {
	const handle = setTimeout(() => void fireSoulUpdate(), msUntilNextRun())
	handle.unref?.()
	return handle
}

async function fireSoulUpdate(): Promise<void> {
	if (!schedulerStarted) return
	if (pendingTimer) {
		clearTimeout(pendingTimer)
		pendingTimer = null
	}
	try {
		if (inFlight) return
		const settings = readSoulDeviceSettings()
		if (!isSoulUpdateEnabled(settings)) return
		inFlight = true
		try {
			scheduledController = new AbortController()
			scheduledRun = runScheduledSoulUpdates(scheduledController.signal)
			await scheduledRun
		} catch (error) {
			console.error("[soul-update] scheduled run failed:", error instanceof Error ? error.message : String(error))
		} finally {
			inFlight = false
			scheduledController = null
			scheduledRun = null
		}
	} finally {
		if (schedulerStarted) pendingTimer = scheduleNextRun()
	}
}

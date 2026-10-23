import { existsSync, readdirSync } from "node:fs"
import { join } from "node:path"
import type {
	InspectedJob,
	InspectedSession,
	InspectedRun,
	SubconsciousDetail,
	InspectedJobDetail,
} from "@clara/shared"
import { authenticatedUserIdFromCookies } from "../core/auth"
import { DEFAULT_USER_ID, userDataDir, runWithUserContext } from "../core/users"
import { CLARA_SCOPE_ID } from "../core/paths"
import { error, type RequestEvent } from "../http-kit"
import { FileChatStore, chatsDirectory } from "../chat/file-store"
import {
	isInnerThoughtMetadata,
	parseAutonomySessionMetadata,
	parseWorkerSessionMetadata,
	isInternalSessionMetadata,
} from "../chat/internal-sessions"
import { sessionIsLocked } from "../chat/privacy"
import { readChatRecord, assertChatDirectory } from "../chat/file-records"
import { readContextSnapshot } from "../chat/context-snapshot"
import { recentActivity } from "../observability/activity"
import { getChatRun } from "../chat/run-state"
import { parseJob, parsePayload, readJobCopies, jobId } from "../tools/jobs/records"
import { jobRelativePath } from "../tools/jobs/files"
import type { JobRecord } from "../tools/jobs/model"
import type { FileChatMetadata, MarkdownChat } from "../chat/markdown"
import type { FileRunRecord } from "../observability/chat-run-history"
import type { RunViewEvent } from "../observability/runs-view"
import type { InnerThought } from "../inner-voice/store"
import type { AutonomySchedule } from "../autonomy/schedule"

// Deliberately bypass chatStore() recovery and job-store initialization/repair.
const stores = new Map<string, FileChatStore>()
function files(user = CLARA_SCOPE_ID) {
	const path = chatsDirectory(user)
	let store = stores.get(path)
	if (!store) {
		store = new FileChatStore(path, user)
		stores.set(path, store)
	}
	return store
}
export async function authorizeInspector(event: RequestEvent): Promise<void> {
	const user = await authenticatedUserIdFromCookies(event.cookies)
	if (!user) error(401, "Login required")
	if (user !== DEFAULT_USER_ID) error(403, "Subconscious inspection is available only to the primary account")
}
const validId = (id: string) => /^[a-zA-Z0-9_-]{1,180}$/.test(id)
function kind(metadata: FileChatMetadata, visited = new Set<string>()): InspectedSession["kind"] | null {
	if (visited.has(metadata.id)) return null
	visited.add(metadata.id)
	const meta = JSON.stringify(metadata.meta)
	if (isInnerThoughtMetadata(meta)) return "thought"
	const autonomy = parseAutonomySessionMetadata(meta)
	if (autonomy?.system.autonomyKind === "generic" && autonomy.system.ownerUserId === CLARA_SCOPE_ID) return "autonomy"
	const worker = parseWorkerSessionMetadata(meta)
	if (worker?.system.ownerUserId === CLARA_SCOPE_ID && worker.system.parentSessionId) {
		const parent = files().readArchive(worker.system.parentSessionId)
		if (parent && kind(parent.metadata, visited)) return "worker"
	}
	return null
}
function session(id: string): MarkdownChat {
	if (!validId(id)) error(404, "Private session not found")
	const chat = files().read(id)
	if (!chat || !kind(chat.metadata)) error(404, "Private session not found")
	if (sessionIsLocked({ ...chat.metadata, meta: JSON.stringify(chat.metadata.meta) }, CLARA_SCOPE_ID, files()))
		error(423, "Private session is locked")
	return chat
}
function source(chat: MarkdownChat): InspectedSession["source"] {
	const state = chat.metadata.meta.innerThought as InnerThought | undefined
	if (!state?.source) return null
	if (state.source.userId !== DEFAULT_USER_ID) return { status: "inaccessible" }
	try {
		const row = files(DEFAULT_USER_ID).session(state.source.sessionId)
		if (!row) return { status: "missing" }
		if (isInternalSessionMetadata(row.meta) || sessionIsLocked(row, DEFAULT_USER_ID, files(DEFAULT_USER_ID)))
			return { status: "inaccessible" }
		return { status: "available", id: row.id, name: row.name, archived: row.archived_at !== null }
	} catch {
		return { status: "inaccessible" }
	}
}
function summary(chat: MarkdownChat): InspectedSession {
	const m = chat.metadata,
		state = m.meta.innerThought as InnerThought | undefined
	return {
		id: m.id,
		name: m.name,
		kind: kind(m)!,
		createdAt: m.created_at,
		updatedAt: m.updated_at,
		archivedAt: m.archived_at,
		status:
			runWithUserContext(CLARA_SCOPE_ID, () => getChatRun(null, m.id))?.status === "running"
				? "running"
				: (state?.status ?? (m.archived_at !== null ? "archived" : "available")),
		pauseReason: state?.pauseReason ?? null,
		source: source(chat),
	}
}
export function inspectorSessions() {
	const warnings: string[] = []
	const sessions: InspectedSession[] = []
	for (const row of files().sessions()) {
		try {
			const chat = files().readArchive(row.id)
			if (!chat) continue
			const type = kind(chat.metadata)
			if (!type || type === "worker") continue
			if (sessionIsLocked(row, CLARA_SCOPE_ID, files())) continue
			sessions.push(summary(chat))
		} catch {
			warnings.push("A private conversation is unreadable; its files have not been changed.")
		}
	}
	return {
		sessions: sessions.sort(
			(a, b) => b.updatedAt - a.updatedAt || b.createdAt - a.createdAt || a.id.localeCompare(b.id),
		),
		warnings,
	}
}
function records<T>(path: string, warnings: string[]): T[] {
	assertChatDirectory(path)
	if (!existsSync(path)) return []
	return readdirSync(path)
		.filter((name) => /^[a-zA-Z0-9_-]+\.json$/.test(name) && !name.endsWith(".events.json"))
		.flatMap((name) => {
			try {
				const record = readChatRecord<T>(join(path, name))
				return record ? [record] : []
			} catch {
				warnings.push("A runtime record is unavailable; inspection did not repair it.")
				return []
			}
		})
}
function jobs(warnings: string[]): JobRecord[] {
	const root = join(userDataDir(CLARA_SCOPE_ID), "tool-jobs", "items")
	assertChatDirectory(root)
	if (!existsSync(root)) return []
	const result: JobRecord[] = []
	for (const shard of readdirSync(root).filter((name) => /^[a-zA-Z0-9_-]{1,2}$/.test(name))) {
		const directory = join(root, shard)
		assertChatDirectory(directory)
		for (const id of readdirSync(directory).filter(jobId)) {
			try {
				result.push(readJobCopies(join(directory, id, "meta.json"), parseJob, false))
			} catch {
				warnings.push("A tool job record is unavailable; inspection did not repair it.")
			}
		}
	}
	return result
}
function jobSummary(job: JobRecord): InspectedJob {
	return {
		id: job.id,
		name: job.name,
		sessionId: job.owner.sessionId!,
		status: job.status,
		mode: job.mode,
		createdAt: job.createdAt,
		updatedAt: job.updatedAt,
		deliveredAt: job.deliveredAt,
		outcome: job.summary.outcomePreview,
		eventStatus: job.event?.status ?? null,
	}
}
interface SavedResult {
	id: string
	sessionId: string
	content: string
	sizeBytes: number
	expiresAt: number
}
function savedResults(id: string, warnings: string[]) {
	return records<SavedResult>(join(files().directory, ".results"), warnings).filter(
		(row) => row.sessionId === id && validId(row.id),
	)
}
export function inspectorDetail(id: string): SubconsciousDetail {
	const chat = session(id),
		warnings: string[] = []
	const own = summary(chat)
	const root = files().directory
	const ownJobRecords = jobs(warnings).filter((j) => j.owner.userId === CLARA_SCOPE_ID && j.owner.sessionId === id)
	const runs: InspectedRun[] = records<FileRunRecord>(join(root, ".runs"), warnings)
		.filter((r) => r.refId === id)
		.map((r) => {
			let saved: RunViewEvent[] = []
			try {
				if (validId(r.id))
					saved = readChatRecord<RunViewEvent[]>(join(root, ".runs", `${r.id}.events.json`)) ?? []
			} catch {
				warnings.push("Run events are unavailable.")
			}
			const live = runWithUserContext(CLARA_SCOPE_ID, () => getChatRun(r.id, id))
			const activityAll = recentActivity().filter(
				(e) => e.event.userId === CLARA_SCOPE_ID && e.event.sessionId === id && e.event.runId === r.id,
			)
			const activity = activityAll.filter((e) => e.type !== "llm.token")
			let phase: string | null = null
			if (r.status === "running") {
				phase = "Run marked running; live phase unavailable"
				if (live?.status === "running") {
					const request = activity.findLast((e) => e.type === "llm.request.started")
					const finished = activity.findLast((e) => e.type === "llm.request.finished")
					const token = activityAll.findLast((e) => e.type === "llm.token" || e.type === "llm.first_token")
					const captured = readContextSnapshot(root, id)
					const generated =
						token &&
						(!request || token.seq > request.seq) &&
						(!finished || token.seq > finished.seq) &&
						(captured?.runId !== r.id ||
							captured.requestIndex !== token.event.requestIndex ||
							Date.parse(token.ts) >= captured.capturedAt)
					if (request && (!finished || request.seq > finished.seq)) {
						phase = generated
							? "Generating"
							: captured?.runId === r.id &&
								  captured.requestIndex === request.event.requestIndex &&
								  captured.capturedAt >= Date.parse(request.ts)
								? "Waiting for first token (inference queue or prefill)"
								: "Waiting for inference (admission or first token)"
					} else if (generated) phase = "Generating"
					else if (
						ownJobRecords.some(
							(job) => job.owner.runId === r.id && ["queued", "running", "pending"].includes(job.status),
						)
					)
						phase = "Waiting for tools or background work"
					else phase = live.phase === "preparing" ? "Preparing context" : "Between model requests"
				}
			}
			return {
				id: r.id,
				status: r.status,
				createdAt: r.createdAt,
				updatedAt: r.updatedAt,
				error: r.error,
				phase,
				events: [
					...(Array.isArray(saved)
						? saved.map(({ eventType, createdAt, payload }) => ({
								eventType,
								createdAt,
								payload,
								source: "saved" as const,
							}))
						: []),
					...activity.map((e) => ({
						eventType: e.type,
						createdAt: Date.parse(e.ts),
						payload: e.event,
						source: "live" as const,
					})),
					...(live?.streamEvents
						.filter((e) => e.type === "context")
						.map((e) => ({
							eventType: "context usage",
							createdAt: live.updatedAt,
							payload: e,
							source: "live" as const,
						})) ?? []),
				],
			}
		})
		.sort((a, b) => a.createdAt - b.createdAt)
	const children: InspectedSession[] = []
	for (const row of files().sessions()) {
		const worker = parseWorkerSessionMetadata(row.meta)
		if (worker?.system.parentSessionId !== id) continue
		try {
			children.push(summary(session(row.id)))
		} catch {
			warnings.push("A delegated session is unavailable.")
		}
	}
	const ownJobs = ownJobRecords.map(jobSummary).sort((a, b) => a.createdAt - b.createdAt)
	const queue = records<{
		id: number
		session_id: string
		status: string
		run_id: string | null
		error: string | null
	}>(join(root, ".queue"), warnings)
		.filter((row) => row.session_id === id)
		.map((row) => ({ id: row.id, status: row.status, runId: row.run_id, error: row.error }))
	let schedule: SubconsciousDetail["schedule"] = null
	if (own.kind === "autonomy" && own.archivedAt === null) {
		try {
			const row = readChatRecord<AutonomySchedule>(join(userDataDir(CLARA_SCOPE_ID), "autonomy", "generic.json"))
			if (row)
				schedule = {
					nextWakeAt: row.nextWakeAt,
					completedAt: row.completedAt,
					lastRestMinutes: row.lastRestMinutes,
				}
		} catch {
			warnings.push("The autonomy schedule is unavailable.")
		}
	}
	let contribution: SubconsciousDetail["contribution"] = null
	if (own.source?.status === "available" && own.source.id) {
		const origin = files(DEFAULT_USER_ID).readArchive(own.source.id)
		const entries = origin?.metadata.meta.innerContributions
		if (Array.isArray(entries)) {
			const entry = entries.find((e: unknown) => !!e && typeof e === "object" && "id" in e && e.id === id) as
				| { text?: unknown; createdAt?: unknown }
				| undefined
			if (typeof entry?.text === "string" && typeof entry.createdAt === "number")
				contribution = { text: entry.text, createdAt: entry.createdAt }
		}
	}
	return {
		session: own,
		messages: chat.messages,
		runs,
		jobs: ownJobs,
		children,
		queue,
		schedule,
		contribution,
		results: savedResults(id, warnings).map(({ id, sizeBytes, expiresAt }) => ({ id, sizeBytes, expiresAt })),
		warnings: [...new Set(warnings)],
	}
}
export function inspectorContext(id: string) {
	session(id)
	return { snapshot: readContextSnapshot(files().directory, id) }
}
export function inspectorJob(id: string, key: string): InspectedJobDetail {
	session(id)
	if (!jobId(key)) error(404, "Job not found")
	const directory = join(userDataDir(CLARA_SCOPE_ID), "tool-jobs", jobRelativePath(key))
	let job: JobRecord
	try {
		job = readJobCopies(join(directory, "meta.json"), parseJob, false)
	} catch {
		error(404, "Job unavailable")
	}
	if (job.id !== key || job.owner.userId !== CLARA_SCOPE_ID || job.owner.sessionId !== id) error(404, "Job not found")
	let args: unknown = null,
		result: unknown = null,
		resultAvailable = false
	try {
		args = readJobCopies(join(directory, "args.json"), parsePayload, false).value
	} catch {
		/* Missing historical arguments. */
	}
	if (job.resultRevision !== null)
		try {
			const payload = readJobCopies(join(directory, "result.json"), parsePayload, false)
			if (payload.revision === job.resultRevision) {
				result = payload.value
				resultAvailable = true
			}
		} catch {
			/* Do not initialize or repair unavailable results. */
		}
	return { record: job, job: jobSummary(job), arguments: args, result, resultAvailable }
}
export function inspectorResult(id: string, key: string) {
	session(id)
	if (!validId(key)) error(404, "Result not found")
	const row = readChatRecord<SavedResult>(join(files().directory, ".results", `${key}.json`))
	if (row?.id !== key || row.sessionId !== id || typeof row.content !== "string") error(404, "Result not found")
	return { content: row.content }
}

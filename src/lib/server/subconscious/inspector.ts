import type { InspectedSession, InspectedRun, SubconsciousDetail, InspectedJobDetail } from "@clara/shared"
import { authenticatedUserIdFromCookies } from "../core/auth"
import { DEFAULT_USER_ID, runWithUserContext, userDataDir } from "../core/users"
import { CLARA_SCOPE_ID } from "../core/paths"
import { error, type RequestEvent } from "../http-kit"
import { chatsDirectory, ChatFileError } from "../chat/file-store"
import { conversationStateQuery } from "../chat/state-engine.ts"
import { unlockedSessionIds } from "../chat/privacy"
import { readContextSnapshot } from "../chat/context-snapshot"
import { recentActivity } from "../observability/activity"
import { getChatRun } from "../chat/run-state"

export async function authorizeInspector(event: RequestEvent): Promise<void> {
	const user = await authenticatedUserIdFromCookies(event.cookies)
	if (!user) error(401, "Login required")
	if (user !== DEFAULT_USER_ID) error(403, "Subconscious inspection is available only to the primary account")
}
/** Native reads never enter chat or job recovery. Scope and grants come only from Core. */
function query<T>(command: string, id?: string, key?: string): T {
	let result: T | { error: string; status: number }
	try {
		result = conversationStateQuery("inspect", {
			command,
			id,
			key,
			directory: chatsDirectory(CLARA_SCOPE_ID),
			sourceDirectory: chatsDirectory(DEFAULT_USER_ID),
			scheduleDirectory: userDataDir(CLARA_SCOPE_ID),
			primaryUserId: DEFAULT_USER_ID,
			unlocked: {
				[CLARA_SCOPE_ID]: unlockedSessionIds(CLARA_SCOPE_ID),
				[DEFAULT_USER_ID]: unlockedSessionIds(DEFAULT_USER_ID),
			},
		})
	} catch (cause) {
		if (cause instanceof Error && (cause as Error & { historyError?: string }).historyError)
			throw new ChatFileError((cause as Error & { historyError: string }).historyError, cause)
		throw cause
	}
	if (result && typeof result === "object" && "error" in result && "status" in result)
		error(result.status, result.error)
	return result
}
function withLiveStatus(session: InspectedSession): InspectedSession {
	return runWithUserContext(CLARA_SCOPE_ID, () => getChatRun(null, session.id))?.status === "running"
		? { ...session, status: "running" }
		: session
}
export function inspectorSessions() {
	const result = query<{ sessions: InspectedSession[]; warnings: string[] }>("sessions")
	return { ...result, sessions: result.sessions.map(withLiveStatus) }
}
export function inspectorDetail(id: string): SubconsciousDetail {
	const { pendingRunIds, ...detail } = query<
		Omit<SubconsciousDetail, "runs"> & { runs: Omit<InspectedRun, "phase" | "events">[]; pendingRunIds: string[] }
	>("detail", id)
	const root = chatsDirectory(CLARA_SCOPE_ID)
	const runs: InspectedRun[] = detail.runs.map((r) => {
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
				else if (pendingRunIds.includes(r.id)) phase = "Waiting for tools or background work"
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
	return { ...detail, session: withLiveStatus(detail.session), children: detail.children.map(withLiveStatus), runs }
}
export function inspectorContext(id: string) {
	query("admit", id)
	return { snapshot: readContextSnapshot(chatsDirectory(CLARA_SCOPE_ID), id) }
}
export function inspectorJob(id: string, key: string): InspectedJobDetail {
	return query("job", id, key)
}
export function inspectorResult(id: string, key: string): { content: string } {
	return query("result", id, key)
}

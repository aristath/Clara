import { runCommand } from "../integrations/shell-exec"
import { shellQuote } from "../integrations/shell-exec"
import { appRoot } from "../core/app-root"
import runtime from "../core/runtime-config.ts"
import { join } from "node:path"
import { currentUserId, runWithUserContext, userDataDir } from "../core/users"
import { USERS_DIR } from "../core/paths"
import { mediaQuery } from "./media-engine"
import { mediaReferences } from "./media-references"
import { randomUUID } from "node:crypto"
import { domainObservations } from "../core/domain-client"

interface Backend {
	kind: "image" | "video"
	id: string
}
interface Deletion {
	version: 1
	id: string
	assets: string[]
	backends: Backend[]
}
export class MediaInUseError extends Error {
	readonly status = 409
}
const directory = () => join(userDataDir(), "assets")
const active = new Map<string, Promise<void>>()
let timer: ReturnType<typeof setInterval> | undefined
function query<T>(op: string, fields: Record<string, unknown>): T {
	try {
		return mediaQuery({ op, directory: directory(), usersDirectory: USERS_DIR, now: Date.now(), ...fields })
	} catch (error) {
		if ((error as { code?: string }).code === "MEDIA_IN_USE") throw new MediaInUseError((error as Error).message)
		throw error
	}
}
function references() {
	const refs = mediaReferences()
	return { assets: [...refs.assets], pending: refs.pending }
}
async function removeBackend(b: Backend) {
	if (b.kind === "image") {
		const result = await runCommand(`python3 ${shellQuote(join(appRoot(), "scripts/clara_media_cleanup.py"))}`, {
			timeoutMs: 30_000,
			env: { MEDIA_STORES: JSON.stringify(runtime.media.imageStores), MEDIA_JOB_ID: b.id },
		})
		if (result.exitCode !== 0) throw new Error("Image backend cleanup is pending: " + result.stderr)
		return
	}
	const base = runtime.services.videoBaseUrl.replace(/\/$/, "")
	const path = "/jobs/"
	const response = await fetch(base + path + encodeURIComponent(b.id), {
		method: "DELETE",
		signal: AbortSignal.timeout(30_000),
	})
	if (!response.ok && response.status !== 404)
		throw new Error(`Media files were removed; ${b.kind} backend cleanup is pending (HTTP ${response.status})`)
}
async function finish(deletion: Deletion): Promise<void> {
	const key = currentUserId() + ":" + deletion.id,
		existing = active.get(key)
	if (existing) return existing
	const callId = randomUUID()
	domainObservations({ pending: { callId, domain: "media", op: "delete", id: deletion.id } })
	const work = (async () => {
		const refs = references()
		const backends = query<Backend[]>("finish-delete", { deletion, references: refs })
		for (const backend of backends) {
			if (query<boolean>("cleanup-allowed", { backend, references: references() })) await removeBackend(backend)
			// The canonical intent stores only its remaining targets. Retain an
			// accepted cleanup here while its local acknowledgement recovers.
			await settle("ack-delete-backend", { id: deletion.id, backend })
		}
		await settle("complete-delete", { id: deletion.id })
	})().finally(() => {
		active.delete(key)
		domainObservations({ settled: callId })
	})
	active.set(key, work)
	return work
}
export async function deleteMediaFiles(id: string): Promise<boolean> {
	if (!query<boolean>("has-deletion", { id })) return false
	const deletion = query<Deletion | null>("begin-delete", { id, references: references() })
	if (!deletion) return false
	startMediaCleanup()
	await finish(deletion)
	return true
}
async function settle(op: string, fields: Record<string, unknown>): Promise<void> {
	let reported = false
	for (;;) {
		try {
			query(op, fields)
			return
		} catch (error) {
			if (!reported) {
				console.warn(
					`Media cleanup ${String(fields.id)} accepted; retrying local settlement:`,
					error instanceof Error ? error.message : String(error),
				)
				reported = true
			}
			await new Promise((resolve) => setTimeout(resolve, 250))
		}
	}
}
export async function retryMediaDeletions(): Promise<void> {
	const rows = query<{ user: string; deletion?: Deletion; error?: string }[]>("scan-deletions", {})
	const work: Promise<void>[] = []
	for (const row of rows) {
		try {
			if (row.error) throw new Error(row.error)
			if (row.deletion)
				runWithUserContext(row.user, () => {
					const deletion = row.deletion!
					// An accepted effect can wait indefinitely for local repair. Future
					// scans skip it and continue dispatching other healthy intents.
					if (!active.has(currentUserId() + ":" + deletion.id))
						work.push(
							finish(deletion).catch((error: unknown) =>
								console.error(
									"Media cleanup will retry:",
									error instanceof Error ? error.message : String(error),
								),
							),
						)
				})
		} catch (error) {
			console.error("Media cleanup will retry:", error instanceof Error ? error.message : String(error))
		}
	}
	await Promise.all(work)
}
export function startMediaCleanup(): void {
	if (timer) return
	const tick = () =>
		void retryMediaDeletions().catch((error) =>
			console.error("Media cleanup scan will retry:", error instanceof Error ? error.message : String(error)),
		)
	timer = setInterval(tick, 30_000)
	timer.unref()
	tick()
}
export function stopMediaCleanup(): void {
	if (timer) clearInterval(timer)
	timer = undefined
}

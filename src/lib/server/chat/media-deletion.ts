import { runCommand } from "../integrations/shell-exec"
import { shellQuote } from "../tools/shell"
import { appRoot } from "../core/app-root"
import runtime from "../core/runtime-config.ts"
import { existsSync, readdirSync } from "node:fs"
import { join } from "node:path"
import { currentUserId, runWithUserContext, userDataDir } from "../core/users"
import { USERS_DIR } from "../core/paths"
import { mediaCatalog } from "./media-catalog"
import { safeMediaName } from "./media-records"
import { mediaQuery } from "./media-engine"
import { mediaReferences } from "./media-references"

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
let scanning = false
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
	const work = (async () => {
		const refs = references()
		const backends = query<Backend[]>("finish-delete", { deletion, references: refs })
		for (const backend of backends) {
			if (!query<boolean>("backend-live", { backend }) && !refs.pending.includes(backend.id))
				await removeBackend(backend)
		}
		query("complete-delete", { id: deletion.id })
	})().finally(() => active.delete(key))
	active.set(key, work)
	return work
}
export async function deleteMediaFiles(id: string): Promise<boolean> {
	if (!safeMediaName(id)) return false
	const pending = existsSync(join(directory(), ".deletions", id + ".json"))
	if (!pending && !mediaCatalog().get(id)) return false
	const deletion = query<Deletion | null>("begin-delete", { id, ...(pending ? {} : { references: references() }) })
	if (!deletion) return false
	startMediaCleanup()
	await finish(deletion)
	return true
}
export async function retryMediaDeletions(): Promise<void> {
	if (scanning || !existsSync(USERS_DIR)) return
	scanning = true
	try {
		for (const user of readdirSync(USERS_DIR, { withFileTypes: true })) {
			if (!user.isDirectory()) continue
			await runWithUserContext(user.name, async () => {
				const intents = join(directory(), ".deletions")
				if (!existsSync(intents)) return
				for (const name of readdirSync(intents)) {
					if (!name.endsWith(".json")) continue
					try {
						await finish(query<Deletion>("read-deletion", { id: name.slice(0, -5) }))
					} catch (error) {
						console.error(
							"Media cleanup will retry:",
							error instanceof Error ? error.message : String(error),
						)
					}
				}
			})
		}
	} finally {
		scanning = false
	}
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

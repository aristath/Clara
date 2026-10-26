import { existsSync, readFileSync, readdirSync, rmSync } from "node:fs"
import { join } from "node:path"
import { currentUserId, runWithUserContext, userDataDir } from "../core/users"
import { USERS_DIR } from "../core/paths"
import { assertRealDirectory, writeAtomicFile } from "../files/atomic"
import { mediaCatalog } from "./media-catalog"
import { safeMediaName, readMediaRecordFile, type MediaRecord } from "./media-records"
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
const directory = () => join(userDataDir(), "assets", ".deletions")
const active = new Map<string, Promise<void>>()
let timer: ReturnType<typeof setInterval> | undefined
let scanning = false
function backend(record: MediaRecord): Backend | null {
	const id = record.provenance?.backend_job_id,
		tool = record.provenance?.tool
	if (typeof id !== "string") return null
	if (tool === "generate_video" || tool === "generate_clara_animation") return { kind: "video", id }
	if (tool === "generate_image" || tool === "edit_image") return { kind: "image", id }
	return null
}
function allRecords(): MediaRecord[] {
	if (!existsSync(USERS_DIR)) return []
	return readdirSync(USERS_DIR, { withFileTypes: true })
		.filter((e) => e.isDirectory())
		.flatMap((e) =>
			runWithUserContext(e.name, () => {
				const dir = join(userDataDir(), "assets")
				if (existsSync(dir))
					for (const file of readdirSync(dir)) {
						const match = /^(.*)\.meta\.json(?:\.bak)?$/.exec(file)
						if (!match) continue
						const id = match[1],
							path = join(dir, id + ".meta.json")
						try {
							readMediaRecordFile(path, id)
						} catch {
							readMediaRecordFile(path + ".bak", id)
						}
					}
				return mediaCatalog().list()
			}),
		)
}
function ownedAssets(record: MediaRecord): string[] {
	const ids = [...(record.ownedAssetIds ?? [])]
	if (record.mimeType !== "application/vnd.clara.comic-strip+json") return ids
	const path = join(userDataDir(), "assets", record.storageKey)
	const value = JSON.parse(readFileSync(path, "utf8")) as {
		schema?: string
		version?: number
		scenes?: { id: string; asset_id?: string; narration_asset_id?: string }[]
		recipe?: { scenes?: { id: string; asset_id?: string; narration?: { asset_id?: string } }[] }
	}
	if (
		value.schema !== "clara.comic-strip" ||
		value.version !== 1 ||
		!Array.isArray(value.scenes) ||
		!Array.isArray(value.recipe?.scenes)
	)
		return ids
	for (const scene of value.scenes) {
		const intent = value.recipe.scenes.find((item) => item.id === scene.id)
		if (!intent) continue
		if (!intent.asset_id && scene.asset_id) ids.push(scene.asset_id)
		if (!intent.narration?.asset_id && scene.narration_asset_id) ids.push(scene.narration_asset_id)
	}
	return ids.filter(safeMediaName)
}
function referencesRecord(record: MediaRecord, id: string): boolean {
	if (JSON.stringify(record).includes(id)) return true
	if (record.mimeType === "application/vnd.clara.comic-strip+json") {
		const owners = readdirSync(USERS_DIR, { withFileTypes: true }).filter((e) => e.isDirectory())
		for (const owner of owners) {
			const path = join(USERS_DIR, owner.name, "assets", record.storageKey)
			if (existsSync(path) && readFileSync(path, "utf8").includes(id)) return true
		}
	}
	return false
}
function parseDeletion(value: unknown): Deletion {
	const d = value as Deletion
	if (
		d?.version !== 1 ||
		!safeMediaName(d.id) ||
		!Array.isArray(d.assets) ||
		!d.assets.every(safeMediaName) ||
		!Array.isArray(d.backends) ||
		!d.backends.every(
			(b) =>
				["image", "video"].includes(b.kind) && typeof b.id === "string" && /^[a-zA-Z0-9_-]{1,100}$/.test(b.id),
		)
	)
		throw new Error("Invalid pending media deletion")
	return d
}
async function removeBackend(b: Backend) {
	const base = (
		b.kind === "image"
			? (process.env.IMAGEGEN_BASE_URL ?? "http://127.0.0.1:1234")
			: (process.env.VIDEOGEN_BASE_URL ?? "http://127.0.0.1:8896")
	).replace(/\/$/, "")
	const path = b.kind === "image" ? "/sdcpp/v1/jobs/" : "/jobs/"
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
		const refs = mediaReferences()
		if (
			deletion.assets.some((id) => refs.pending.includes(id)) ||
			deletion.backends.some((b) => refs.pending.includes(b.id))
		)
			throw new MediaInUseError("Media is in use by pending work")
		const records = allRecords()
		const retained = new Set<string>()
		for (const id of deletion.assets)
			if (
				id !== deletion.id &&
				(refs.assets.has(id) ||
					records.some((record) => !deletion.assets.includes(record.id) && referencesRecord(record, id)))
			)
				retained.add(id)
		for (const child of retained) {
			const record = records.find((record) => record.id === child)
			if (record) for (const nested of ownedAssets(record)) retained.add(nested)
		}
		for (const id of deletion.assets) if (!retained.has(id)) mediaCatalog().delete(id)
		for (const b of deletion.backends) {
			const live = allRecords().some((record) => {
				const other = backend(record)
				return other?.kind === b.kind && other.id === b.id
			})
			if (!live && !refs.pending.includes(b.id)) await removeBackend(b)
		}
		rmSync(join(directory(), deletion.id + ".json"), { force: true })
	})().finally(() => active.delete(key))
	active.set(key, work)
	return work
}
export async function deleteMediaFiles(id: string): Promise<boolean> {
	if (!safeMediaName(id)) return false
	assertRealDirectory(directory())
	const path = join(directory(), id + ".json")
	if (existsSync(path)) {
		await finish(parseDeletion(JSON.parse(readFileSync(path, "utf8"))))
		return true
	}
	const root = mediaCatalog().get(id)
	if (!root) return false
	const refs = mediaReferences()
	if (refs.pending.includes(id) || (backend(root) && refs.pending.includes(backend(root)!.id)))
		throw new MediaInUseError("Media is in use by pending work")
	const records = mediaCatalog().list(),
		byId = new Map(records.map((record) => [record.id, record])),
		candidates = new Set<string>([id])
	const visit = (record: MediaRecord) => {
		const owned = ownedAssets(record)
		for (const child of owned)
			if (!candidates.has(child) && byId.has(child)) {
				candidates.add(child)
				visit(byId.get(child)!)
			}
		const b = backend(record)
		if (record.mimeType.startsWith("video/") && b)
			for (const other of records) {
				const match = backend(other)
				if (other.mimeType.startsWith("image/") && match?.kind === b.kind && match.id === b.id)
					candidates.add(other.id)
			}
	}
	visit(root)
	const retained = new Set([...candidates].filter((child) => child !== id && refs.assets.has(child)))
	// An asset outside the deletion graph can independently own/reference a derivative.
	for (const record of allRecords())
		if (!candidates.has(record.id)) {
			for (const child of candidates) if (child !== id && referencesRecord(record, child)) retained.add(child)
		}
	// Keep descendants of retained shared media too.
	for (const child of retained) {
		for (const nested of byId.has(child) ? ownedAssets(byId.get(child)!) : []) retained.add(nested)
	}
	const ids = [...candidates].filter((child) => !retained.has(child))
	const backends = [
		...new Map(
			ids.flatMap((child) => {
				const b = backend(byId.get(child)!)
				return b ? [[b.kind + ":" + b.id, b] as const] : []
			}),
		).values(),
	]
	const deletion: Deletion = { version: 1, id, assets: ids, backends }
	writeAtomicFile(path, JSON.stringify(deletion) + "\n", true)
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
				if (!existsSync(directory())) return
				assertRealDirectory(directory())
				for (const name of readdirSync(directory())) {
					if (!name.endsWith(".json")) continue
					try {
						await finish(parseDeletion(JSON.parse(readFileSync(join(directory(), name), "utf8"))))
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

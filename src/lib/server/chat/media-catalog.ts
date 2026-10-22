import { join } from "node:path"
import { currentUserId, DEFAULT_USER_ID, runWithUserContext, userDataDir } from "../core/users"
import { GLOBAL_PLAYBOOK_USER_ID } from "../core/paths"
import { publishSyncAvailable } from "../sync/change-signal"
import { MediaCatalog, type MediaRecord } from "./media-records.ts"

const catalogs = new Map<string, MediaCatalog>()

export function mediaCatalog(): MediaCatalog {
	const directory = join(userDataDir(), "assets")
	let catalog = catalogs.get(directory)
	if (!catalog) {
		const userId = currentUserId()
		catalog = new MediaCatalog(directory, (external) =>
			publishSyncAvailable(userId, "assets", external ? null : undefined),
		)
		catalogs.set(directory, catalog)
	}
	return catalog
}

export interface VisibleMediaRecord {
	record: MediaRecord
	owner: string
	shared: boolean
}

/** Creative outputs are shared; uploaded references and internal files remain private. */
function isExpression(record: MediaRecord): boolean {
	const tool = record.provenance?.tool
	return (
		record.source === "tool" &&
		typeof tool === "string" &&
		(tool.startsWith("generate_") || tool === "edit_image") &&
		(/^(image|audio|video)\//.test(record.mimeType) || record.mimeType === "application/vnd.clara.comic-strip+json")
	)
}

function includesClaraExpressions(): boolean {
	return currentUserId() === DEFAULT_USER_ID && currentUserId() !== GLOBAL_PLAYBOOK_USER_ID
}

/** Read visibility only. Mutations always use the current profile's own catalog. */
export function visibleMediaRecord(id: string): VisibleMediaRecord | null {
	const owned = mediaCatalog().get(id)
	if (owned) return { record: owned, owner: currentUserId(), shared: false }
	if (!includesClaraExpressions()) return null
	const record = runWithUserContext(GLOBAL_PLAYBOOK_USER_ID, () => mediaCatalog().get(id))
	return record && isExpression(record) ? { record, owner: GLOBAL_PLAYBOOK_USER_ID, shared: true } : null
}

export function visibleMediaRecords(): VisibleMediaRecord[] {
	const owned = mediaCatalog()
		.list()
		.map((record) => ({ record, owner: currentUserId(), shared: false }))
	if (!includesClaraExpressions()) return owned
	const ids = new Set(owned.map(({ record }) => record.id))
	const shared = runWithUserContext(GLOBAL_PLAYBOOK_USER_ID, () => mediaCatalog().list())
		.filter((record) => !ids.has(record.id) && isExpression(record))
		.map((record) => ({ record, owner: GLOBAL_PLAYBOOK_USER_ID, shared: true }))
	return [...owned, ...shared]
}

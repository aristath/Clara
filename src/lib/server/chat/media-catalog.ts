import { join } from "node:path"
import { currentUserId, DEFAULT_USER_ID, runWithUserContext, userDataDir } from "../core/users"
import { GLOBAL_PLAYBOOK_USER_ID } from "../core/paths"
import { mediaQuery } from "./media-engine"
import { MediaCatalog, type MediaRecord } from "./media-records.ts"

const catalogs = new Map<string, MediaCatalog>()

export function mediaCatalog(): MediaCatalog {
	const directory = join(userDataDir(), "assets")
	let catalog = catalogs.get(directory)
	if (!catalog) {
		catalog = new MediaCatalog(directory)
		catalogs.set(directory, catalog)
	}
	return catalog
}

export interface VisibleMediaRecord {
	record: MediaRecord
	owner: string
	shared: boolean
}

/** Core supplies trusted profile roots; the package applies the visibility rules. */
export function mediaScope(observe = false): Record<string, unknown> {
	const owner = currentUserId()
	const catalog = mediaCatalog()
	if (observe) catalog.observe()
	const shared =
		owner === DEFAULT_USER_ID && owner !== GLOBAL_PLAYBOOK_USER_ID
			? runWithUserContext(GLOBAL_PLAYBOOK_USER_ID, () => mediaCatalog())
			: undefined
	if (observe) shared?.observe()
	return {
		directory: catalog.directory,
		owner,
		sharedDirectory: shared?.directory,
		sharedOwner: shared ? GLOBAL_PLAYBOOK_USER_ID : undefined,
		now: Date.now(),
	}
}

/** Read visibility only. Mutations always use the current profile's own catalog. */
export function visibleMediaRecord(id: string): VisibleMediaRecord | null {
	if (!id) return null
	return mediaQuery<VisibleMediaRecord[]>({ op: "visible", ...mediaScope(), id })[0] ?? null
}

export function visibleMediaRecords(): VisibleMediaRecord[] {
	return mediaQuery({ op: "visible", ...mediaScope(true) })
}

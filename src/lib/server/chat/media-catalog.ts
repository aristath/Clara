import { join } from "node:path"
import { currentUserId, userDataDir } from "../core/users"
import { publishSyncAvailable } from "../sync/change-signal"
import { MediaCatalog } from "./media-records.ts"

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

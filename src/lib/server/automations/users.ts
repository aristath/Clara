import { readdirSync, existsSync } from "node:fs"
import { USERS_DIR } from "../core/paths"
import { DEFAULT_USER_ID, sanitizeUserId, runWithUserContext } from "../core/users"
import { getAutomationStore, type AutomationStore } from "./store"

/** Same on-disk user discovery as login profiles, including retained internal scopes. */
export function automationUserIds(): string[] {
	const ids = new Set([DEFAULT_USER_ID])
	if (existsSync(USERS_DIR))
		for (const entry of readdirSync(USERS_DIR, { withFileTypes: true }))
			if (entry.isDirectory() && sanitizeUserId(entry.name) === entry.name) ids.add(entry.name)
	return [...ids]
}
export function forAutomationUsers<T>(fn: (store: AutomationStore) => T): T[] {
	const results: T[] = []
	for (const userId of automationUserIds())
		try {
			results.push(runWithUserContext(userId, () => fn(getAutomationStore(userId))))
		} catch (error) {
			console.warn("Automation user storage unavailable; will retry", userId, error)
		}
	return results
}

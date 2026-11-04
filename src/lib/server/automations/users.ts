import { USERS_DIR } from "../core/paths"
import { DEFAULT_USER_ID, runWithUserContext } from "../core/users"
import { automationQuery } from "./engine"
import { getAutomationStore, type AutomationStore } from "./store"

/** Same on-disk user discovery as login profiles, including retained internal scopes. */
export function automationUserIds(): string[] {
	return automationQuery({ op: "userIds", usersDirectory: USERS_DIR, defaultUserId: DEFAULT_USER_ID })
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

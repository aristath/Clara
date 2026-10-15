import type { Database as DatabaseType } from "better-sqlite3"
import { getUserStateHandle } from "../core/user-db"
import type { AutomationStore } from "./store"
const testDatabases = new WeakMap<AutomationStore, DatabaseType>()
/** Phone records retain their existing SQLite owner; automation records never use this connection. */
export function automationPhoneDatabase(store: AutomationStore): DatabaseType {
	return testDatabases.get(store) ?? getUserStateHandle(store.userId).db
}
export function __setAutomationPhoneDatabaseForTests(store: AutomationStore, db: DatabaseType): void {
	testDatabases.set(store, db)
}

import type { Database as DatabaseType } from "better-sqlite3"
import { join } from "node:path"
import { randomUUID } from "node:crypto"
import { CLARA_DIR } from "../core/paths"
import { createAutomationStore, __setAutomationStoreForTests, type AutomationStore } from "./store"
import { __setAutomationPhoneDatabaseForTests } from "./phone-store"
const stores = new WeakMap<DatabaseType, AutomationStore>()
export function testAutomationStore(db: DatabaseType): AutomationStore {
	let store = stores.get(db)
	if (!store) {
		store = createAutomationStore(join(CLARA_DIR, ".test-automations", randomUUID()))
		__setAutomationPhoneDatabaseForTests(store, db)
		stores.set(db, store)
	}
	__setAutomationStoreForTests(store)
	return store
}

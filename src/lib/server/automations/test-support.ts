import { join } from "node:path"
import { randomUUID } from "node:crypto"
import { CLARA_DIR } from "../core/paths"
import { createAutomationStore, __setAutomationStoreForTests, type AutomationStore } from "./store"
export function testAutomationStore(): AutomationStore {
	const store = createAutomationStore(join(CLARA_DIR, ".test-automations", randomUUID()))
	__setAutomationStoreForTests(store)
	return store
}

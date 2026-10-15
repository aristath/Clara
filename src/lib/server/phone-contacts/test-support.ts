import { randomUUID } from "node:crypto"
import { join } from "node:path"
import { CLARA_DIR } from "../core/paths"
import { createPhoneContactStore, __setPhoneContactStoreForTests } from "./store"
export function testContactStore() {
	const store = createPhoneContactStore(join(CLARA_DIR, ".test-phone-contacts", randomUUID()))
	__setPhoneContactStoreForTests(store)
	return store
}

const byDatabase = new WeakMap<object, ReturnType<typeof createPhoneContactStore>>()
export function testContactStoreForDatabase(db: object) {
	let store = byDatabase.get(db)
	if (!store) {
		store = testContactStore()
		byDatabase.set(db, store)
	}
	__setPhoneContactStoreForTests(store)
	return store
}

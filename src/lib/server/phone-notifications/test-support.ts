import { randomUUID } from "node:crypto"
import { join } from "node:path"
import { CLARA_DIR } from "../core/paths"
import { createPhoneNotificationStore, __setPhoneNotificationStoreForTests } from "./persistence"
export function testPhoneNotificationStore() {
	const store = createPhoneNotificationStore(join(CLARA_DIR, ".test-phone-notifications", randomUUID()))
	__setPhoneNotificationStoreForTests(store)
	return store
}

import { randomUUID } from "node:crypto"
import { join } from "node:path"
import { CLARA_DIR } from "../core/paths"
import { createTodoStore } from "./store"

export function testTodoStore() {
	return createTodoStore(join(CLARA_DIR, ".test-todos", randomUUID()))
}

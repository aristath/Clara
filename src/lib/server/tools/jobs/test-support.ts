import { mkdtempSync, rmSync } from "node:fs"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { afterEach } from "vitest"
import { ToolJobStore, type JobRecord } from "./store"
import { closeJobFiles } from "./files"
import { FileChatStore } from "../../chat/file-store"
import { fixtureSession } from "../../chat/file-test-support"
import { updateDocument } from "../../chat/document"

const roots: string[] = []
export function testJobStore(path = ":memory:"): ToolJobStore {
	const root = path === ":memory:" ? mkdtempSync(join(tmpdir(), "clara-test-jobs-")) : path + ".files"
	roots.push(root)
	const files = new FileChatStore(join(root, "chats"), "user-1")
	if (!files.read("chat")) {
		fixtureSession(files, "chat")
		files.appendMessage("chat", "assistant", "A test action.")
	}
	return new ToolJobStore(join(root, "actions"))
}
export function patchJob(store: ToolJobStore, id: string, patch: Partial<JobRecord>): void {
	const row = store.files.get(id)!
	store.files.commit({ ...row, ...patch, revision: row.revision + 1 })
}
export function corruptJobPayloads(store: ToolJobStore, id: string, names = ["args", "result"]): void {
	updateDocument(store.files.chats, "chat", (chat) => {
		for (const items of [chat.actions ?? {}, ...chat.messages.map((message) => message.actions ?? {})]) {
			const action = items[id]
			if (action) for (const name of names) delete action.payloads[name + ".json"]
		}
	})
}
afterEach(() => {
	for (const root of roots.splice(0)) {
		closeJobFiles(join(root, "actions"))
		rmSync(root, { recursive: true, force: true })
	}
})

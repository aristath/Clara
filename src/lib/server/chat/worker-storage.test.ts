import { beforeEach } from "vitest"
import { enableTestCoreEffects } from "../../../server/test-core-owner"
import { CLARA_DIR } from "../core/paths"
beforeEach(() => enableTestCoreEffects(CLARA_DIR))
import { existsSync, mkdirSync, readFileSync, renameSync, statSync } from "node:fs"
import { join } from "node:path"
import { afterEach, expect, it } from "vitest"
import { fixtureSession, fixtureVisibleSessions, testChatFiles } from "./file-test-support"
import { FileChatStore } from "./file-store"
import { documentFiles, documentIndex } from "./document"
import { recoverFileChats } from "./recovery"
import { closeJobFiles } from "../tools/jobs/files"
import { ToolJobStore } from "../tools/jobs/store"
import { readChatFile, writeChatFile } from "../tools/chat-files"
import { chatToolResultId } from "./tool-result-test-support"
import { readStoredToolResult } from "./tool-result-test-support"
afterEach(() => closeJobFiles())
function worker(files: FileChatStore, id = "system_worker_test_0") {
	fixtureSession(files, id)
	files.update(id, (chat) => {
		chat.metadata.meta = {
			system: { kind: "worker", jobId: "test", ownerUserId: files.userId, parentSessionId: "parent" },
			listening_mode: "disabled",
		}
	})
	return id
}
it("keeps worker state and file-tool edits in workers across archive changes and reopening", async () => {
	const files = testChatFiles()
	fixtureSession(files, "parent")
	const id = worker(files)
	const message = files.appendMessage(id, "assistant", "Delegated result")!
	const path = join(files.directory, "workers", id + ".md")
	expect(files.path(id)).toBe(path)
	expect(existsSync(join(files.directory, id + ".md"))).toBe(false)
	expect(fixtureVisibleSessions(files).map((session) => session.id)).toEqual(["parent"])
	const before = files.read(id)!
	for (const archived of [123, null]) {
		files.update(id, (chat) => {
			chat.metadata.archived_at = archived
		})
		expect(files.path(id)).toBe(path)
		const cold = new FileChatStore(files.directory, files.userId, false)
		expect(cold.messages(id)).toEqual(before.messages)
		expect(cold.findMessage(message.id)?.chat.metadata.meta).toEqual(before.metadata.meta)
		expect(documentIndex(files.directory).map((chat) => chat.metadata.id)).toContain(id)
	}
	const page = readChatFile({ path: "workers/" + id + ".md" }, files)
	await writeChatFile(
		{
			path: page.data!.path,
			expected_sha256: page.data!.sha256,
			content: page.text.replace("Delegated result", "Reviewed result"),
		},
		files,
	)
	expect(readFileSync(path, "utf8")).toContain("Reviewed result")
	expect(readChatFile({ path: id + ".md" }, files).data).toHaveProperty("path", "workers/" + id + ".md")
	expect(files.delete(id)).toBe(true)
	expect(existsSync(path)).toBe(false)
})
it.each(["", "archived"])("repairs workers in the %s folder by moving the exact same file", (folder) => {
	const files = testChatFiles()
	const id = worker(files)
	files.appendMessage(id, "user", "Original task")
	if (folder)
		files.update(id, (chat) => {
			chat.metadata.archived_at = 123
		})
	const path = files.path(id)
	const original = readFileSync(path)
	const inode = statSync(path).ino
	const old = join(files.directory, folder, id + ".md")
	if (folder) {
		// An archived worker still belongs with workers, not archived public chats.
		mkdirSync(join(files.directory, folder), { recursive: true })
	}
	renameSync(path, old)
	const cold = new FileChatStore(files.directory, files.userId, false)
	recoverFileChats(cold)
	expect(cold.path(id)).toBe(path)
	expect(readFileSync(path)).toEqual(original)
	expect(statSync(path).ino).toBe(inode)
	expect(existsSync(old)).toBe(false)
	expect(documentFiles(files.directory)).toEqual([{ id, path }])
})
it("recovers worker actions and exact message results after a cold reopen", async () => {
	const parent = testChatFiles()
	const files = new FileChatStore(join(parent.directory, "chats"), parent.userId)
	const id = worker(files)
	const message = files.appendMessage(id, "assistant", {
		version: 3,
		parts: [{ type: "tool_result", id: "discovery", name: "tools_list", result: "Original discovery result" }],
	})!
	const root = join(files.directory, "../actions")
	const store = new ToolJobStore(root)
	const input = {
		name: "read_doc",
		args: { path: "storage.md" },
		callId: "call",
		owner: { userId: files.userId, sessionId: id, messageId: message.id, runId: "run", workspace: "/tmp" },
		resources: [],
		dependencies: [],
	}
	const job = store.create(input)
	closeJobFiles(root)
	const cold = new ToolJobStore(root)
	expect(cold.create(input).id).toBe(job.id)
	cold.finish(job.id, "succeeded", { ok: true, text: "Read inside worker" })
	cold.markDelivered(job.id)
	closeJobFiles(root)
	expect(new ToolJobStore(root).getResult(job.id)?.text).toBe("Read inside worker")
	expect(
		(await readStoredToolResult(chatToolResultId(message.id, "discovery")!, id, undefined, files.directory)).text,
	).toBe("Original discovery result")
	expect(existsSync(join(files.directory, id + ".md"))).toBe(false)
})
it("uses worker metadata rather than treating similarly named ordinary chats as workers", () => {
	const files = testChatFiles()
	fixtureSession(files, "system_worker_ordinary")
	expect(files.path("system_worker_ordinary")).toBe(join(files.directory, "system_worker_ordinary.md"))
	const id = worker(files, "delegated-without-prefix")
	expect(files.path(id)).toBe(join(files.directory, "workers", id + ".md"))
})

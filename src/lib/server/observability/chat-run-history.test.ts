import { expect, it } from "vitest"
import { readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { runWithUserContext } from "../core/users"
import { chatStore } from "../chat/file-store"
import { updateDocument } from "../chat/document"
import { fixtureSession } from "../chat/file-test-support"
import { allChatRunRecords, getChatRunRecord, listChatRunRecords } from "./chat-run-history"

function record(id: string, refId: string, sequenceId: number, updatedAt = sequenceId) {
	return {
		id,
		refId,
		sequenceId,
		updatedAt,
		kind: "chat" as const,
		title: id,
		status: "done" as const,
		summary: null,
		error: null,
		createdAt: 1,
	}
}

it("reads thousands of runs from one canonical conversation without changing it", () => {
	runWithUserContext("history-many-runs", () => {
		const files = chatStore()
		fixtureSession(files, "chat")
		updateDocument(files.directory, "chat", (chat) => {
			;(chat.state ??= {}).runs = Object.fromEntries(
				Array.from({ length: 10000 }, (_, index) => [String(index), record(String(index), "chat", index)]),
			)
		})
		const before = readFileSync(files.path("chat"))
		expect(listChatRunRecords(200).map((run) => run.id)).toEqual(
			Array.from({ length: 200 }, (_, index) => String(9999 - index)),
		)
		expect(readFileSync(files.path("chat"))).toEqual(before)
	})
})

it("preserves visibility, tie ordering and slicing and rechecks locks on every read", () => {
	runWithUserContext("history-visibility", () => {
		const files = chatStore()
		for (const id of ["public", "private", "worker"]) fixtureSession(files, id)
		for (const [session, runs] of [
			["public", [record("public-one", "public", 1, 50), record("public-two", "public", 6, 50)]],
			["private", [record("private", "private", 2, 100)]],
			["worker", [record("worker", "worker", 3, 100)]],
		] as const)
			updateDocument(files.directory, session, (chat) => {
				;(chat.state ??= {}).runs = Object.fromEntries(runs.map((run) => [run.id, run]))
				if (session === "private") chat.metadata.meta.privacy = { private: true }
				if (session === "worker") chat.metadata.meta.system = { kind: "inner_thought", ownerUserId: "clara" }
			})
		expect(listChatRunRecords(3).map((run) => run.id)).toEqual(["public-two", "public-one"])
		expect(listChatRunRecords(1).map((run) => run.id)).toEqual(["public-two"])
		expect(listChatRunRecords(0)).toEqual([])
		expect(getChatRunRecord("private")).toBeNull()
		expect(allChatRunRecords()).toHaveLength(4)
		updateDocument(files.directory, "private", (chat) => {
			delete chat.metadata.meta.privacy
		})
		updateDocument(files.directory, "public", (chat) => {
			chat.metadata.meta.privacy = { private: true }
		})
		expect(listChatRunRecords(10).map((run) => run.id)).toEqual(["private"])
		expect(getChatRunRecord("private")?.id).toBe("private")
	})
})

it("keeps healthy history usable while a damaged chat makes a missing exact identity uncertain", () => {
	runWithUserContext("history-damaged-record", () => {
		const files = chatStore()
		fixtureSession(files, "healthy")
		updateDocument(files.directory, "healthy", (chat) => {
			;(chat.state ??= {}).runs = { saved: record("saved", "healthy", 1) }
		})
		writeFileSync(join(files.directory, "damaged.md"), "Unreadable canonical chat")
		expect(listChatRunRecords().map((run) => run.id)).toEqual(["saved"])
		expect(getChatRunRecord("saved")?.id).toBe("saved")
		expect(() => getChatRunRecord("unknown")).toThrow()
		expect(readFileSync(join(files.directory, "damaged.md"), "utf8")).toBe("Unreadable canonical chat")
	})
})

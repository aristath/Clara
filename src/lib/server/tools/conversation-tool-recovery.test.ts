import { mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { expect, it, vi } from "vitest"
import { formatLocalDateTime } from "../../../../apps/clara-ui/src/browser/index.js"
import { enableTestCoreEffects, restartTestCoreOwner } from "../../../server/test-core-owner"
import { CLARA_DIR } from "../core/paths"
import { conversationTool, conversationToolWrite } from "../chat/tool-application"
import { domainTransport } from "../core/domain-client"
import { GoTransportError } from "../core/go-engine"
import { fixtureMessage, fixtureSession, testChatFiles } from "../chat/file-test-support"
import { lockSession, markSessionPrivate, unlockSession } from "../chat/privacy"
import { readChatMessages } from "./chat"
import { readChatFile, writeChatFile } from "./chat-files"

it("retains an accepted note through reply loss and Core replacement without restoring it over a newer note", async () => {
	const files = testChatFiles()
	fixtureSession(files, "note-recovery")
	await enableTestCoreEffects(CLARA_DIR)
	const original = domainTransport.async
	let lost = false
	const spy = vi.spyOn(domainTransport, "async").mockImplementation(async (request, signal) => {
		const reply = await original<Record<string, unknown>>(request, signal)
		if (
			!lost &&
			request.domain === "conversation-tool" &&
			request.op === "conversation_memory_write" &&
			(reply.next as Record<string, unknown> | undefined)?.saved === true
		) {
			lost = true
			files.update("note-recovery", (chat) => {
				chat.note = "A newer accepted note"
			})
			await restartTestCoreOwner()
			throw new GoTransportError("Accepted note publication reply lost")
		}
		return reply
	})
	try {
		expect(
			await conversationToolWrite(
				"conversation_memory_write",
				{ content: "Original accepted note" },
				{ sessionId: "note-recovery" },
				files,
			),
		).toMatchObject({ ok: true })
		expect(lost).toBe(true)
		expect(files.read("note-recovery")?.note).toBe("A newer accepted note")
	} finally {
		spy.mockRestore()
	}
})

it("retains an accepted file edit through reply loss and Core replacement without replaying it over a newer edit", async () => {
	const files = testChatFiles()
	fixtureSession(files, "file-recovery")
	fixtureMessage(files, "file-recovery", "user", "Original discussion")
	await enableTestCoreEffects(CLARA_DIR)
	const page = readChatFile({ path: "file-recovery.md" }, files)
	const original = domainTransport.async
	let lost = false
	const spy = vi.spyOn(domainTransport, "async").mockImplementation(async (request, signal) => {
		const reply = await original<Record<string, unknown>>(request, signal)
		if (
			!lost &&
			request.domain === "conversation-tool" &&
			request.op === "chat_write_file" &&
			(reply.next as Record<string, unknown> | undefined)?.saved
		) {
			lost = true
			files.update("file-recovery", (chat) => {
				chat.metadata.name = "A newer accepted title"
			})
			await restartTestCoreOwner()
			throw new GoTransportError("Accepted conversation edit reply lost")
		}
		return reply
	})
	try {
		expect(
			await writeChatFile(
				{
					path: "file-recovery.md",
					content: page.text.replace("Original discussion", "Corrected discussion"),
					expected_sha256: page.data!.sha256,
				},
				files,
			),
		).toMatchObject({ ok: true, text: "Conversation file saved." })
		expect(lost).toBe(true)
		expect(files.session("file-recovery")?.name).toBe("A newer accepted title")
		expect(files.messages("file-recovery")[0].content.parts).toContainEqual({
			type: "text",
			text: "Corrected discussion",
		})
	} finally {
		spy.mockRestore()
	}
})

it("keeps native tool grants through actual Core loss and honors later revocation", async () => {
	const files = testChatFiles()
	fixtureSession(files, "private-tool")
	const id = fixtureMessage(files, "private-tool", "user", "A private source message")
	markSessionPrivate("private-tool", "fixture-password", files)
	lockSession("private-tool", files)
	const read = () => readChatMessages({ message_ids: [id] }, { sessionId: "private-tool" }, files)
	expect(read).toThrow("Session is locked")
	expect(unlockSession("private-tool", "fixture-password", files)).toBe("ok")
	expect(read().text).toContain("A private source message")
	await restartTestCoreOwner()
	expect(read().text).toContain("A private source message")
	lockSession("private-tool", files)
	expect(read).toThrow("Session is locked")
	await restartTestCoreOwner()
	expect(read).toThrow("Session is locked")
})

it("retains the original tool source through Core loss and rejects a replacement store", async () => {
	const files = testChatFiles()
	fixtureSession(files, "source")
	const id = fixtureMessage(files, "source", "user", "Original source")
	const read = () => readChatMessages({ message_ids: [id] }, { sessionId: "source" }, files)
	expect(read().text).toContain("Original source")
	const held = files.directory + "-held"
	renameSync(files.directory, held)
	try {
		await restartTestCoreOwner()
		expect(read).toThrow()
		expect(() => conversationTool("chat_list_files", {}, {}, files)).toThrow()
		mkdirSync(files.directory)
		writeFileSync(join(files.directory, "source.md"), "A replacement must not become authoritative")
		expect(read).toThrow()
		expect(() => conversationTool("chat_list_files", {}, {}, files)).toThrow()
	} finally {
		rmSync(files.directory, { force: true, recursive: true })
		renameSync(held, files.directory)
	}
	expect(read().text).toContain("Original source")
	expect(conversationTool("chat_list_files", {}, {}, files).text).toContain("source.md")
})

it("formats native search results in the execution host's timezone with JS score rounding", () => {
	const files = testChatFiles()
	fixtureSession(files, "search-timezone")
	const when = Date.parse("2024-07-01T00:00:00Z")
	fixtureMessage(files, "search-timezone", "user", "A literal timezone example", when)
	const query = ["literal", ...Array.from({ length: 15 }, (_, index) => `missing${index}`)].join(" ")
	try {
		for (const zone of ["UTC", "Europe/Athens", "America/Los_Angeles"]) {
			vi.stubEnv("TZ", zone)
			const result = conversationTool("search_previous_chats", { query }, {}, files)
			expect(result.text).toContain(formatLocalDateTime(when))
			expect(result.text).toContain("similarity 0.063")
			expect(result.data).toMatchObject({ count: 1 })
		}
	} finally {
		vi.unstubAllEnvs()
	}
})

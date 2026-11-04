import { execFileSync } from "node:child_process"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, expect, it, vi } from "vitest"

let home: string
vi.mock("node:os", async (importOriginal) => ({
	...(await importOriginal<typeof import("node:os")>()),
	homedir: () => home,
}))
beforeEach(() => {
	home = mkdtempSync(join(tmpdir(), "identity-reactions-"))
})
afterEach(() => {
	rmSync(home, { recursive: true, force: true })
})

it("reads and marks only the requested profile's reactions through the real CLI", async () => {
	vi.resetModules()
	const { chatStore } = await import("../chat/file-store")
	const { fixtureSession, fixtureMessage } = await import("../chat/file-test-support")
	const ids: Record<string, number> = {}
	for (const userId of ["_user-1", "user-2"]) {
		const files = chatStore(userId)
		fixtureSession(files, "chat", "Reactions", 1, 1, null)
		ids[userId] = fixtureMessage(files, "chat", "assistant", `${userId} private content`, 1)
		files.updateMessage("chat", ids[userId], (message) => {
			message.reaction = "like"
			message.reaction_created_at = 2
		})
	}
	const script = new URL("../../../../scripts/soul-reactions.mjs", import.meta.url).pathname
	const run = (args: string[], input?: string): unknown =>
		JSON.parse(
			execFileSync(process.execPath, [script, ...args], {
				env: { ...process.env, HOME: home },
				input,
				encoding: "utf8",
			}),
		)
	expect(run(["count", "--threshold", "1", "--user", "_user-1"])).toEqual([{ count: 1 }])
	const rows = run(["list", "--user", "_user-1"]) as {
		user_id: string
		message_id: number
		type: string
		message_content: string
	}[]
	expect(rows.map((row) => row.user_id)).toEqual(["_user-1"])
	expect(JSON.stringify(rows)).not.toContain("user-2 private")
	const foreign = { ...rows[0], user_id: "user-2", message_id: ids["user-2"] }
	expect(run(["mark", "--user", "_user-1"], JSON.stringify([...rows, foreign]))).toEqual({ ok: true, updated: 1 })
	expect(chatStore("_user-1").readArchive("chat")?.messages[0].reaction_processed).toBe(true)
	expect(chatStore("user-2").readArchive("chat")?.messages[0].reaction_processed).not.toBe(true)
})

it("accepts large streamed CLI acknowledgements without EAGAIN or split UTF-8 corruption", async () => {
	vi.resetModules()
	const { chatStore } = await import("../chat/file-store")
	const { fixtureSession, fixtureMessage } = await import("../chat/file-test-support")
	const files = chatStore("large-input")
	fixtureSession(files, "large")
	const text = "Exact α😀".repeat(4000)
	const id = fixtureMessage(files, "large", "assistant", text)
	files.updateMessage("large", id, (message) => {
		message.reaction = "heart"
	})
	const row = {
		user_id: files.userId,
		message_id: id,
		type: "heart",
		message_content: JSON.stringify(files.messages("large")[0].content),
		context_window: [],
	}
	const input = JSON.stringify(Array.from({ length: 40 }, () => row))
	expect(Buffer.byteLength(input)).toBeGreaterThan(1024 * 1024)
	const script = new URL("../../../../scripts/soul-reactions.mjs", import.meta.url).pathname
	const result = execFileSync(process.execPath, [script, "mark", "--user", files.userId], {
		env: { ...process.env, HOME: home },
		input,
		encoding: "utf8",
	})
	expect(JSON.parse(result)).toEqual({ ok: true, updated: 1 })
	expect(files.messages("large")[0]).toMatchObject({
		reaction_processed: true,
		content: { parts: [{ type: "text", text }] },
	})
}, 20000)

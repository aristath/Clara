import { expect, it } from "vitest"
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { execFileSync } from "node:child_process"
it("removes only obsolete recall metadata and preserves message bytes and all other metadata", () => {
	const root = mkdtempSync(join(tmpdir(), "clara-chat-recall-migration-"))
	try {
		const chats = join(root, "users/user-1/chats")
		mkdirSync(chats, { recursive: true })
		const path = join(chats, "history.md"),
			metadata = {
				format: 1,
				id: "history",
				name: "Mary",
				created_at: 1,
				updated_at: 2,
				meta: {
					privacy: { locked: true },
					related_memories: { 42: { items: [{ id: "old-memory", score: 0.9 }] } },
					reasoning_effort: "xhigh",
				},
			}
		const body =
			'=== exact original message ===\nMary was OK. Ελληνικά.\n{"related_memories":"this is literal user text"}\n'
		const original = "---\n" + JSON.stringify(metadata, null, 2) + "\n---\n" + body
		writeFileSync(path, original)
		const script = join(process.cwd(), "scripts/remove-chat-memory-associations.mjs")
		const preview = JSON.parse(execFileSync(process.execPath, [script, root], { encoding: "utf8" })) as {
			chat_headers: number
		}
		expect(preview.chat_headers).toBe(1)
		expect(readFileSync(path, "utf8")).toBe(original)
		const result = JSON.parse(execFileSync(process.execPath, [script, root, "--apply"], { encoding: "utf8" })) as {
			message_bodies_preserved: boolean
			chat_headers: number
		}
		const saved = readFileSync(path, "utf8"),
			end = saved.indexOf("\n---\n", 4),
			header = JSON.parse(saved.slice(4, end)) as unknown
		const expected = structuredClone(metadata)
		delete (expected.meta as { related_memories?: unknown }).related_memories
		expect(header).toEqual(expected)
		expect(saved.slice(end + 5)).toBe(body)
		expect(result.message_bodies_preserved).toBe(true)
		expect(
			(
				JSON.parse(execFileSync(process.execPath, [script, root, "--apply"], { encoding: "utf8" })) as {
					message_bodies_preserved: boolean
					chat_headers: number
				}
			).chat_headers,
		).toBe(0)
	} finally {
		rmSync(root, { recursive: true, force: true })
	}
})

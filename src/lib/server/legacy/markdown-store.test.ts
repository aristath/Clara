import { afterEach, describe, expect, it, vi } from "vitest"
import { randomUUID } from "node:crypto"
import { existsSync, readFileSync, writeFileSync } from "node:fs"
import type { Settings } from "$lib/types/settings"
import { saveMarkdownLegacyMemory } from "./markdown-store"
import { legacyMemoriesDirectory, saveMemory } from "./store"
import { runWithUserContext } from "../core/users"
import { markdownMemoryEngine } from "../memory/markdown-config"
import { chatStore } from "../chat/file-store"
import { prepareAccounts } from "./accounts"

const settings: Settings = {
	llmBaseUrl: "http://unused.invalid/v1",
	llmApiKey: "test",
	defaultModel: "test",
	contextSize: 0,
	workspace: "/tmp",
	mcpServers: [],
	memoryStore: { backend: "markdown" },
}
const input = () => ({
	capture_id: randomUUID(),
	accounts: [{ text: "  Η Δημήτρα είπε: ίσως ήρθε κι η Ελένη.\r\n```\n~/literal\n```\n" }],
	metadata: {
		title: "An uncertain recollection",
		memory: "The narrator recalls Dimitra saying that Eleni may also have come.",
		people: ["Dimitra", "Eleni"],
		tags: ["uncertainty"],
		event_date: { description: "Perhaps summer 2014", start: "2014", end: "2014" },
	},
})
afterEach(() => vi.restoreAllMocks())

describe("legacy capture through the external memory engine", () => {
	it("preserves originals, English policy, sources, typed dates and durable retry identity", async () => {
		await runWithUserContext("legacy-engine", async () => {
			const args = input()
			const first = await saveMarkdownLegacyMemory(args, settings)
			expect(first.replayed).toBe(false)
			expect(first.path).toContain("/legacy/memory-engine/records/")
			expect(readFileSync(first.path, "utf8")).toContain(`\n${args.accounts[0].text}\n`)
			const again = await saveMarkdownLegacyMemory(args, settings)
			expect(again).toEqual({ ...first, replayed: true })
			const engine = markdownMemoryEngine(settings, "legacy")
			const document = await engine.run("get", { id: first.id })
			expect(document.record.taxonomies).toMatchObject({
				people: [
					{ type: "text", text: "Dimitra" },
					{ type: "text", text: "Eleni" },
				],
				event_time: [
					{ type: "time", time: { start: "2014", end: "2014", description: "Perhaps summer 2014" } },
				],
			})
			await expect(
				saveMarkdownLegacyMemory({ ...args, metadata: { ...args.metadata, memory: "Changed" } }, settings),
			).rejects.toThrow("different or edited")
			writeFileSync(
				first.path,
				readFileSync(first.path, "utf8").replace("The narrator recalls", "A manual edit recalls"),
			)
			await expect(saveMarkdownLegacyMemory(args, settings)).rejects.toThrow("different or edited")
			await expect(
				saveMarkdownLegacyMemory(
					{
						...input(),
						metadata: { memory: "Aristeidis recalls an event with uncertain timing.", title: "Ανάμνηση" },
					},
					settings,
				),
			).rejects.toThrow("Greek script")
		})
	})

	it("handles competing publishers without merging accounts or overwriting a winner", async () => {
		const args = input()
		await runWithUserContext("legacy-race", async () => {
			const receipts = await Promise.all(
				Array.from({ length: 4 }, () => saveMarkdownLegacyMemory(args, settings)),
			)
			expect(new Set(receipts.map((receipt) => receipt.id)).size).toBe(1)
			expect(receipts.filter((receipt) => !receipt.replayed)).toHaveLength(1)
			expect((await markdownMemoryEngine(settings, "legacy").run("stats", undefined)).records).toBe(1)
			const different = await saveMarkdownLegacyMemory({ ...args, capture_id: randomUUID() }, settings)
			expect(different.id).not.toBe(receipts[0].id)
		})
	})

	it("keeps users isolated and leaves previous-format files byte-for-byte unchanged", async () => {
		const args = input()
		const a = await runWithUserContext("legacy-alice", async () => {
			const old = saveMemory(args)
			const bytes = readFileSync(old.path)
			const saved = await saveMarkdownLegacyMemory(args, settings)
			expect(readFileSync(old.path)).toEqual(bytes)
			expect(saved.path).not.toBe(old.path)
			expect(legacyMemoriesDirectory()).not.toBe(markdownMemoryEngine(settings, "legacy").root)
			return saved
		})
		const b = await runWithUserContext("legacy-bob", () => saveMarkdownLegacyMemory(args, settings))
		expect(a.id).not.toBe(b.id)
		expect(existsSync(a.path)).toBe(true)
		expect(existsSync(b.path)).toBe(true)
	})

	it("verifies selected chat sources before first save and can replay after the chat is deleted", async () => {
		await runWithUserContext("legacy-sourced", async () => {
			const files = chatStore(),
				session = randomUUID()
			files.create({
				format: 1,
				id: session,
				name: "Source",
				name_source: "manual",
				created_at: 1,
				updated_at: 1,
				agent_id: null,
				archived_at: null,
				meta: {},
			})
			const message = files.appendMessage(session, "user", "A memory of Dimitra.")!
			const accounts = prepareAccounts({ sources: [{ session_id: session, message_id: message.id }] }, files)
			const args = { ...input(), accounts }
			const receipt = await saveMarkdownLegacyMemory(args, settings, files)
			expect(
				(await markdownMemoryEngine(settings, "legacy").run("get", { id: receipt.id })).record.sources?.[0],
			).toMatchObject({ session_id: session, message_id: message.id })
			files.delete(session)
			expect((await saveMarkdownLegacyMemory(args, settings, files)).replayed).toBe(true)
			await expect(
				saveMarkdownLegacyMemory({ ...args, capture_id: randomUUID() }, settings, files),
			).rejects.toThrow()
		})
	})
})

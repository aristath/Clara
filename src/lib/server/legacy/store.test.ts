import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync, statSync } from "node:fs"
import { join } from "node:path"
import { describe, expect, it, vi, afterEach } from "vitest"
import { runWithUserContext, userDataDir } from "../core/users.ts"
import * as atomic from "../files/atomic.ts"
import { legacyMemoriesDirectory, memoryId, saveMemory, validateMetadata } from "./store.ts"
import { prepareAccounts } from "./accounts.ts"
import { chatStore } from "../chat/file-store.ts"
import { randomUUID } from "node:crypto"

afterEach(() => {
	vi.restoreAllMocks()
})
function input(capture: string = randomUUID()) {
	return {
		capture_id: capture,
		accounts: [{ text: "  A summer with Dimitra.\r\nMaybe 2014?\n```text\nLiteral fence\n```\n\n" }],
		metadata: {
			title: "A summer",
			memory: "The narrator recalls a summer, perhaps in 2014.",
			people: ["Dimitra"],
			tags: ["travel"],
			event_date: { description: "Perhaps summer 2014" },
		},
	}
}
function header(path: string) {
	return JSON.parse(/^---\n([\s\S]*?)\n---\n/.exec(readFileSync(path, "utf8"))![1]) as Record<string, unknown>
}

describe("legacy Markdown storage", () => {
	it.each([
		["title", { title: "Μια ανάμνηση" }],
		["memory", { memory: "I remember Δημήτρα." }],
		["people[1]", { people: ["Eleni", "Δημήτρα"] }],
		["activities[1]", { activities: ["travel", "μουσική"] }],
		["topics[1]", { topics: ["childhood", "σχολείο"] }],
		["tags[1]", { tags: ["travel", "ἀνάμνηση"] }],
		["event_date.description", { event_date: { description: "ίσως το 2014" } }],
	])("rejects Greek script in metadata.%s before persistence without dropping content", (field, metadata) => {
		const args = {
			...input(),
			metadata: { memory: "Aristeidis recalls an event with uncertain timing.", title: "A memory", ...metadata },
		}
		const before = structuredClone(args)
		const publish = vi.spyOn(atomic, "writeAtomicFile")
		try {
			saveMemory(args)
			throw new Error("Expected language rejection")
		} catch (error) {
			expect((error as Error).message).toContain(`metadata.${field}`)
			expect((error as Error).message).toContain("Greek script is not allowed")
		}
		expect(publish).not.toHaveBeenCalled()
		expect(args).toEqual(before)
		expect(existsSync(join(legacyMemoriesDirectory(), `${memoryId(args.capture_id)}.md`))).toBe(false)
	})
	it("preserves Greek originals while accepting English Unicode, Latin names and lowercase tags", () => {
		const original = "  Η Δημήτρα είπε: «Ίσως ήρθε κι η Ελένη».\r\n\n"
		const saved = saveMemory({
			capture_id: randomUUID(),
			accounts: [{ text: original }],
			metadata: {
				title: "A café visit — perhaps in 2014",
				memory: "The narrator recalls Dimitra saying, “Perhaps Eleni came too.” José’s presence is uncertain…",
				people: ["Dimitra", "Eleni", "José"],
				activities: ["visiting a café"],
				topics: ["childhood memories"],
				tags: ["café", "uncertainty"],
				event_date: { description: "Perhaps summer 2014", start: "2014" },
			},
		})
		expect(readFileSync(saved.path, "utf8")).toContain(`\n${original}\n`)
		expect(header(saved.path)).toMatchObject({
			people: ["Dimitra", "Eleni", "José"],
			tags: ["café", "uncertainty"],
		})
	})
	it("rejects uppercase tags rather than silently changing them", () => {
		const args = {
			...input(),
			metadata: {
				memory: "Aristeidis recalls an event with uncertain timing.",
				title: "Music",
				tags: ["music", "ADHD"],
			},
		}
		expect(() => saveMemory(args)).toThrow("metadata.tags[1] must be lowercase English")
		expect(args.metadata.tags).toEqual(["music", "ADHD"])
		expect(existsSync(join(legacyMemoriesDirectory(), `${memoryId(args.capture_id)}.md`))).toBe(false)
	})
	it("writes verbatim originals and separately labeled memory with safe YAML-subset frontmatter", () => {
		const args = input()
		args.metadata.title = 'A summer: "remembered"'
		args.metadata.tags.push("---\nmisleading: frontmatter")
		const saved = saveMemory(args)
		const file = readFileSync(saved.path, "utf8")
		expect(saved.path).toBe(join(userDataDir(), "legacy", "memories", `${saved.id}.md`))
		expect(saved.id).toMatch(/^[a-f0-9]{64}$/)
		expect(file).toContain(`\n\n\`\`\`\`text\n${args.accounts[0].text}\n\`\`\`\``)
		expect(file).toContain("## Memory")
		expect(file).toContain("Supplied account; no verified chat source reference.")
		expect(header(saved.path)).toMatchObject({
			format: 1,
			id: saved.id,
			type: "memory",
			title: args.metadata.title,
			tags: args.metadata.tags,
			event_date: { description: "Perhaps summer 2014" },
			sources: [],
			recorded_at: saved.recorded_at,
		})
		expect(header(saved.path)).not.toHaveProperty("memory")
		expect(statSync(saved.path).mode & 0o777).toBe(0o600)
	})
	it("requires a standalone memory, preserving unknown event dates", () => {
		const saved = saveMemory({
			capture_id: randomUUID(),
			accounts: [{ text: "I can't remember when." }],
			metadata: { memory: "Aristeidis recalls an event with uncertain timing.", title: "A memory" },
		})
		expect(header(saved.path)).toMatchObject({ people: [], activities: [], topics: [], tags: [] })
		expect(header(saved.path)).not.toHaveProperty("event_date")
		expect(readFileSync(saved.path, "utf8")).toContain(
			"## Memory\n\nAristeidis recalls an event with uncertain timing.",
		)
		for (const memory of [undefined, null, "", " "])
			expect(() => validateMetadata({ title: "A memory", memory })).toThrow(/metadata.memory/)
	})
	it("replays an unchanged operation, but never deduplicates distinct operations by content", () => {
		const args = input()
		const first = saveMemory(args)
		const before = readFileSync(first.path, "utf8")
		const retry = saveMemory(args)
		expect(retry).toEqual({ ...first, replayed: true })
		expect(readFileSync(first.path, "utf8")).toBe(before)
		const second = saveMemory({ ...args, capture_id: randomUUID() })
		expect(second.id).not.toBe(first.id)
		expect(second.path).not.toBe(first.path)
		expect(() =>
			saveMemory({
				...args,
				metadata: { memory: "Aristeidis recalls an event with uncertain timing.", title: "Changed" },
			}),
		).toThrow(/different content/)
		expect(readFileSync(first.path, "utf8")).toBe(before)
	})
	it("replays a saved sourced account even if the original conversation has since been removed", () => {
		const files = chatStore(),
			id = randomUUID()
		files.create({
			format: 1,
			id,
			name: "Source",
			name_source: "manual",
			created_at: 1,
			updated_at: 1,
			agent_id: null,
			archived_at: null,
			meta: {},
		})
		const message = files.appendMessage(id, "user", "Eleni was there.")!
		const accounts = prepareAccounts({ sources: [{ session_id: id, message_id: message.id }] })
		const args = {
			capture_id: randomUUID(),
			accounts,
			metadata: { memory: "Aristeidis recalls an event with uncertain timing.", title: "Eleni" },
		}
		const saved = saveMemory(args)
		expect(header(saved.path).sources).toEqual([accounts[0].source])
		const another = saveMemory({ ...args, capture_id: randomUUID() })
		expect(another.id).not.toBe(saved.id)
		files.delete(id)
		expect(saveMemory(args).id).toBe(saved.id)
		expect(() => saveMemory({ ...args, capture_id: randomUUID() })).toThrow(/not found/)
	})
	it("does not publish when source validation or metadata validation fails", () => {
		const args = {
			capture_id: randomUUID(),
			accounts: [
				{
					text: "Invented",
					source: { session_id: "missing", message_id: 1, part: 0, recorded_at: new Date(0).toISOString() },
				},
			],
			metadata: { memory: "Aristeidis recalls an event with uncertain timing.", title: "X" },
		}
		expect(() => saveMemory(args)).toThrow(/not found/)
		expect(existsSync(join(legacyMemoriesDirectory(), `${memoryId(args.capture_id)}.md`))).toBe(false)
		for (const metadata of [
			{},
			{ title: " " },
			{ title: "two\nlines" },
			{ title: "X", user_id: "other" },
			{ title: "X", tags: "tag" },
			{ title: "X", people: [1] },
			{ title: "X", memory: "" },
			{ title: "X", event_date: { description: "x", start: "2025-02-29" } },
			{ title: "X", event_date: { description: "x", start: "2020-13" } },
			{ title: "X", event_date: { description: "x", start: "last year" } },
			{ title: "X", event_date: { description: "x", start: "2020", end: "2019" } },
		])
			expect(() => validateMetadata({ memory: "A standalone memory.", ...metadata })).toThrow()
		expect(
			validateMetadata({
				memory: "Aristeidis recalls an event.",
				title: "X",
				event_date: { description: "2014 to February 2015", start: "2014", end: "2015-02" },
			}),
		).toMatchObject({ event_date: { start: "2014", end: "2015-02" } })
	})
	it("isolates callers and ignores no user-selected destination, including traversal in operation IDs", () => {
		const args = input("../../outside")
		const first = runWithUserContext("legacy-one", () => saveMemory(args))
		const second = runWithUserContext("legacy-two", () => saveMemory(args))
		expect(first.id).not.toBe(second.id)
		expect(first.path).toContain("/users/legacy-one/legacy/memories/")
		expect(second.path).toContain("/users/legacy-two/legacy/memories/")
		for (const field of ["user_id", "path", "id"])
			expect(() => saveMemory({ ...input(), [field]: "../../elsewhere" })).toThrow(/Unknown/)
	})
	it("rejects symlink records, roots and ancestors without touching their targets", () => {
		const args = input(),
			saved = saveMemory(args)
		const target = join(userDataDir(), "outside.md")
		writeFileSync(target, "Keep me")
		rmSync(saved.path)
		symlinkSync(target, saved.path)
		expect(() => saveMemory(args)).toThrow()
		expect(readFileSync(target, "utf8")).toBe("Keep me")
		runWithUserContext("legacy-symlink", () => {
			mkdirSync(userDataDir(), { recursive: true })
			symlinkSync(join(userDataDir("legacy-one"), "legacy"), join(userDataDir(), "legacy"))
			expect(() => saveMemory(input())).toThrow(/real directory/)
		})
	})
	it("refuses changed or damaged existing records without overwriting them", () => {
		const args = input(),
			saved = saveMemory(args)
		writeFileSync(saved.path, readFileSync(saved.path, "utf8").replace("Literal fence", "Altered original"))
		expect(() => saveMemory(args)).toThrow(/has changed/)
		writeFileSync(saved.path, "Damaged header")
		expect(() => saveMemory(args)).toThrow(/invalid frontmatter/)
		expect(readFileSync(saved.path, "utf8")).toBe("Damaged header")
	})
	it("preserves the capture digest and refuses to overwrite a later edit of derived content", () => {
		const args = input(),
			saved = saveMemory(args)
		const before = readFileSync(saved.path, "utf8")
		const digest = header(saved.path).capture_sha256
		const edited = before.replace(
			"The narrator recalls a summer, perhaps in 2014.",
			"The narrator may recall a summer in 2014.",
		)
		writeFileSync(saved.path, edited)
		expect(header(saved.path).capture_sha256).toBe(digest)
		expect(() => saveMemory(args)).toThrow(/Saved memory has changed/)
		expect(readFileSync(saved.path, "utf8")).toBe(edited)
		expect(edited.split("## Original accounts — verbatim")[1].split("## Context references")[0]).toBe(
			before.split("## Original accounts — verbatim")[1].split("## Context references")[0],
		)
	})
	it("returns the concurrent winner only when the operation and content agree", () => {
		const args = input()
		const write = atomic.writeAtomicFile
		vi.spyOn(atomic, "writeAtomicFile").mockImplementationOnce((path, content, exclusive) => {
			saveMemory(args) // Competing publisher wins after the initial absent-record check.
			write(path, content, exclusive)
		})
		expect(saveMemory(args).replayed).toBe(true)
		expect(
			readdirSync(legacyMemoriesDirectory()).filter((name) => name.startsWith(memoryId(args.capture_id))),
		).toHaveLength(1)
		const conflicting = input()
		vi.spyOn(atomic, "writeAtomicFile").mockImplementationOnce((path, content, exclusive) => {
			saveMemory({
				...conflicting,
				metadata: { memory: "Aristeidis recalls an event with uncertain timing.", title: "Other account" },
			})
			write(path, content, exclusive)
		})
		expect(() => saveMemory(conflicting)).toThrow(/different content/)
	})
	it("surfaces write failure and recovers a crash after publication without duplicate files", () => {
		const args = input()
		const write = atomic.writeAtomicFile
		vi.spyOn(atomic, "writeAtomicFile").mockImplementationOnce(() => {
			throw new Error("Disk unavailable")
		})
		expect(() => saveMemory(args)).toThrow(/Disk unavailable/)
		expect(existsSync(join(legacyMemoriesDirectory(), `${memoryId(args.capture_id)}.md`))).toBe(false)
		vi.spyOn(atomic, "writeAtomicFile").mockImplementationOnce((path, content, exclusive) => {
			write(path, content, exclusive, () => {
				throw new Error("Crash before acknowledgment")
			})
		})
		expect(() => saveMemory(args)).toThrow(/Crash before acknowledgment/)
		expect(saveMemory(args).replayed).toBe(true)
		expect(
			readdirSync(legacyMemoriesDirectory()).filter((name) => name.startsWith(memoryId(args.capture_id))),
		).toHaveLength(1)
	})
})

import { mkdtemp, readFile, rm, stat, utimes, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import {
	claimScratchpadQueue,
	completeScratchpadQueue,
	listScratchpad,
	pushScratchpadQueue,
	readScratchpadFile,
	readScratchpadJson,
	resolveScratchpadPath,
	writeScratchpadFile,
	writeScratchpadJson,
} from "./scratchpad"

let roots: string[] = []

async function tempRoot() {
	const root = await mkdtemp(join(tmpdir(), "assistant-scratchpad-test-"))
	roots.push(root)
	return root
}

afterEach(async () => {
	await Promise.all(roots.map((root) => rm(root, { recursive: true, force: true })))
	roots = []
})

describe("scratchpad files", () => {
	it("keeps paths inside the scratchpad root", async () => {
		const root = await tempRoot()
		expect(resolveScratchpadPath("tasks/demo/latest.json", root)).toBe(join(root, "tasks/demo/latest.json"))
		expect(() => resolveScratchpadPath("../escape", root)).toThrow(/may not contain/)
		expect(() => resolveScratchpadPath("/tmp/escape", root)).toThrow(/must be relative/)
	})

	it("writes files atomically and supports append reads", async () => {
		const root = await tempRoot()
		await writeScratchpadFile("tasks/demo/artifacts.md", "one\n", { root })
		await writeScratchpadFile("tasks/demo/artifacts.md", "two\n", { root, mode: "append" })

		const result = await readScratchpadFile("tasks/demo/artifacts.md", { root })
		expect(result.content).toBe("one\ntwo\n")

		const entries = await listScratchpad("tasks", { root, recursive: true })
		expect(entries.map((entry) => entry.path)).toContain("tasks/demo/artifacts.md")
	})

	it("limits file reads without returning the whole file", async () => {
		const root = await tempRoot()
		await writeScratchpadFile("big.txt", "abcdef", { root })

		const result = await readScratchpadFile("big.txt", { root, maxBytes: 3 })

		expect(result.content).toBe("abc")
		expect(result.bytes).toBe(6)
		expect(result.truncated).toBe(true)
	})

	it("reads and writes JSON snapshots", async () => {
		const root = await tempRoot()
		await writeScratchpadJson("tasks/demo/latest.json", { active: 2 }, { root })

		await expect(readScratchpadJson("tasks/demo/latest.json", { root })).resolves.toEqual({ active: 2 })
		await expect(readScratchpadJson("missing.json", { root })).resolves.toBeNull()
	})

	it("lists missing scratchpad directories as empty", async () => {
		const root = await tempRoot()
		await expect(listScratchpad("missing", { root })).resolves.toEqual([])
	})
})

describe("scratchpad queues", () => {
	it("pushes items with optional dedupe", async () => {
		const root = await tempRoot()
		const first = await pushScratchpadQueue("tasks/demo/articles.jsonl", [
			{ url: "https://a.test", title: "A" },
			{ url: "https://b.test", title: "B" },
		], { root, dedupeKey: "url" })
		const second = await pushScratchpadQueue("tasks/demo/articles.jsonl", [
			{ url: "https://a.test", title: "A again" },
			{ url: "https://c.test", title: "C" },
		], { root, dedupeKey: "url" })

		expect(first.added).toBe(2)
		expect(second).toMatchObject({ added: 1, skipped: 1, total: 3 })
		const raw = await readFile(join(root, "tasks/demo/articles.jsonl"), "utf-8")
		expect(raw.trim().split("\n")).toHaveLength(3)
	})

	it("claims leased items and completes them", async () => {
		const root = await tempRoot()
		await pushScratchpadQueue("queue.jsonl", [{ n: 1 }, { n: 2 }], { root })

		const claimed = await claimScratchpadQueue("queue.jsonl", { root, limit: 1, leaseSeconds: 30 })
		expect(claimed.claimed).toHaveLength(1)
		expect(claimed.claimed[0].item).toEqual({ n: 1 })

		const secondClaim = await claimScratchpadQueue("queue.jsonl", { root, limit: 10 })
		expect(secondClaim.claimed.map((entry) => entry.item)).toEqual([{ n: 2 }])

		const complete = await completeScratchpadQueue("queue.jsonl", [claimed.claimed[0]], "done", {
			root,
			result: { stored: true },
		})
		expect(complete.updated).toBe(1)

		const entries = (await readFile(join(root, "queue.jsonl"), "utf-8"))
			.trim()
			.split("\n")
			.map((line) => JSON.parse(line))
		expect(entries[0]).toMatchObject({ status: "done", result: { stored: true } })
	})

	it("requires the current claim id when completing claimed items", async () => {
		const root = await tempRoot()
		await pushScratchpadQueue("queue.jsonl", [{ n: 1 }], { root })
		const claimed = await claimScratchpadQueue("queue.jsonl", { root, limit: 1 })

		const withoutClaim = await completeScratchpadQueue("queue.jsonl", [{ id: claimed.claimed[0].id }], "done", { root })
		const withWrongClaim = await completeScratchpadQueue("queue.jsonl", [{ id: claimed.claimed[0].id, claim_id: "wrong" }], "done", { root })
		const withClaim = await completeScratchpadQueue("queue.jsonl", [claimed.claimed[0]], "done", { root })

		expect(withoutClaim).toMatchObject({ updated: 0, missing_claim_id: [claimed.claimed[0].id] })
		expect(withWrongClaim).toMatchObject({ updated: 0, claim_mismatch: [claimed.claimed[0].id] })
		expect(withClaim.updated).toBe(1)
	})

	it("reclaims expired leases", async () => {
		const root = await tempRoot()
		await pushScratchpadQueue("queue.jsonl", [{ n: 1 }], { root })
		const first = await claimScratchpadQueue("queue.jsonl", { root, limit: 1, leaseSeconds: 1 })

		const path = join(root, "queue.jsonl")
		const entry = JSON.parse((await readFile(path, "utf-8")).trim())
		entry.lease_until = new Date(Date.now() - 1000).toISOString()
		await writeScratchpadFile("queue.jsonl", `${JSON.stringify(entry)}\n`, { root })

		const second = await claimScratchpadQueue("queue.jsonl", { root, limit: 1 })
		expect(second.claimed).toHaveLength(1)
		expect(second.claimed[0].id).toBe(first.claimed[0].id)
		expect(second.claimed[0].claim_id).not.toBe(first.claimed[0].claim_id)
		expect(second.claimed[0].attempts).toBe(2)
	})

	it("removes stale lock files before updating a queue", async () => {
		const root = await tempRoot()
		const lockPath = join(root, ".queue.jsonl.lock")
		await writeFile(lockPath, "", "utf-8")
		const old = new Date(Date.now() - 31 * 60 * 1000)
		await utimes(lockPath, old, old)

		const result = await pushScratchpadQueue("queue.jsonl", [{ n: 1 }], { root })

		expect(result.added).toBe(1)
		await expect(stat(lockPath)).rejects.toMatchObject({ code: "ENOENT" })
	})
})

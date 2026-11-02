import { execFileSync } from "node:child_process"
import {
	chmodSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	renameSync,
	rmSync,
	mkdirSync,
	writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, expect, it, vi } from "vitest"
import { identityQuery } from "../core/identity-engine.ts"
import { GoTransportError } from "../core/go-engine.ts"
import { PresenceStore } from "./store.ts"
const roots: string[] = []
function root() {
	const path = mkdtempSync(join(tmpdir(), "clara-presence-recovery-"))
	roots.push(path)
	return path
}
function nativePids(): number[] {
	try {
		return execFileSync("pgrep", ["-P", String(process.pid), "-x", "identity"], { encoding: "utf8" })
			.trim()
			.split(/\s+/)
			.map(Number)
	} catch {
		return []
	}
}
async function kill() {
	const [pid] = nativePids()
	expect(pid).toBeGreaterThan(0)
	process.kill(pid, "SIGKILL")
	await vi.waitFor(() => expect(nativePids()).not.toContain(pid))
}
afterEach(() => {
	vi.restoreAllMocks()
	for (const path of roots.splice(0)) rmSync(path, { recursive: true, force: true })
})
it.each(["  Café\nready α🐶  ", "Lone UTF16 unit \ud800"])(
	"recovers repeated lost replies for %j without duplicate files",
	async (text) => {
		const store = new PresenceStore(root()),
			original = identityQuery.async
		let losses = 2
		vi.spyOn(identityQuery, "async").mockImplementation(async (request) => {
			const reply = await original(request)
			if (request.domain === "presence" && request.op === "write" && losses-- > 0) {
				await kill()
				throw new GoTransportError("Completed presence reply lost")
			}
			return reply
		})
		const saved = await store.writeAsync(text, "same-invocation", 1000)
		expect(saved.text).toBe(text)
		expect(saved.created_at).toBe("1970-01-01T00:00:01.000Z")
		expect(store.read(saved.id)).toEqual({ ...saved, text: Buffer.from(text).toString("utf8") })
		if (!text.includes("\ud800"))
			expect(await store.writeAsync("Cafe\u0301 ready α🐶", "different-invocation", 9000)).toEqual(saved)
		expect(readdirSync(store.directory)).toEqual([saved.id + ".md"])
		expect(readFileSync(join(store.directory, saved.id + ".md"), "utf8")).toBe(
			`---\n${JSON.stringify({ id: saved.id, created_at: saved.created_at })}\n---\n${Buffer.from(saved.text).toString("utf8")}`,
		)
	},
)
it.skipIf(process.getuid?.() === 0)(
	"recovers an initial filesystem permission failure without losing the pending write",
	async () => {
		const parent = root(),
			store = new PresenceStore(join(parent, "presence")),
			original = identityQuery.async
		let repaired = false
		chmodSync(parent, 0)
		vi.spyOn(identityQuery, "async").mockImplementation(async (request) => {
			const reply = await original(request)
			const value = reply as { error?: string; retryable?: boolean }
			if (request.domain === "presence" && request.op === "prepare-write" && value.error && !repaired) {
				expect(value.retryable).toBe(true)
				chmodSync(parent, 0o700)
				repaired = true
			}
			return reply
		})
		try {
			const saved = await store.writeAsync("retained work", "permission-repair", 1000)
			expect(repaired).toBe(true)
			expect(store.read(saved.id)).toEqual(saved)
		} finally {
			chmodSync(parent, 0o700)
		}
	},
)
it("recognizes the saved UTF8 effect after a fresh invocation replay", async () => {
	const store = new PresenceStore(root())
	const first = await store.writeAsync("lone \ud800", "same", 1000)
	const repeated = await store.writeAsync("lone \ud800", "same", 9000)
	expect(repeated).toEqual({ ...first, text: "lone �" })
	expect(readdirSync(store.directory)).toEqual([first.id + ".md"])
})
it("orders concurrent same-text writes and retains all distinct states", async () => {
	const store = new PresenceStore(join(root(), "new/presence"))
	const copies = await Promise.all(
		Array.from({ length: 30 }, (_, i) =>
			store.writeAsync(i % 2 ? "Cafe\u0301\nready" : "Café ready", `same-${i}`, 1000 + i),
		),
	)
	expect(new Set(copies.map((x) => x.id)).size).toBe(1)
	expect(readdirSync(store.directory)).toHaveLength(1)
	await Promise.all(
		Array.from({ length: 20 }, (_, i) => store.writeAsync(`different ${i}`, `different-${i}`, 2000 + i)),
	)
	expect(store.list(100).entries).toHaveLength(21)
})
it("retains the original directory through worker loss and a foreign replacement", async () => {
	const outer = root(),
		directory = join(outer, "presence"),
		held = join(outer, "held"),
		foreign = join(outer, "foreign")
	const store = new PresenceStore(directory),
		original = identityQuery.async
	let lost = false,
		repaired = false
	vi.spyOn(identityQuery, "async").mockImplementation(async (request) => {
		const reply = await original(request)
		if (request.domain === "presence" && request.op === "write" && !lost) {
			lost = true
			renameSync(directory, held)
			mkdirSync(directory)
			writeFileSync(join(directory, "keep"), "foreign")
			await kill()
			throw new GoTransportError("Directory moved after completed presence write")
		}
		const value = reply as { retryable?: boolean; error?: string }
		if (request.domain === "presence" && request.op === "write" && value.retryable && !repaired) {
			expect(readdirSync(directory)).toEqual(["keep"])
			const healthy = new PresenceStore(join(outer, "healthy"))
			healthy.write("healthy work", "healthy", 3000)
			expect(healthy.list().entries).toHaveLength(1)
			renameSync(directory, foreign)
			renameSync(held, directory)
			repaired = true
		}
		return reply
	})
	const entry = await store.writeAsync("pending state", "retained", 1000)
	expect(repaired).toBe(true)
	expect(store.read(entry.id)).toEqual(entry)
	expect(readdirSync(directory)).toEqual([entry.id + ".md"])
	expect(readFileSync(join(foreign, "keep"), "utf8")).toBe("foreign")
})
it("does not let a conflicting invocation overwrite its earlier entry", async () => {
	const store = new PresenceStore(root())
	const entry = await store.writeAsync("saved", "conflict", 1000)
	await expect(store.writeAsync("different", "conflict", 2000)).rejects.toThrow(
		"already saved different presence text",
	)
	expect(store.read(entry.id)).toEqual(entry)
	expect(await store.writeAsync("healthy", "other", 3000)).toMatchObject({ text: "healthy" })
})

it("resolves relative directories at the caller and retains an awaited write's original destination", async () => {
	const initial = process.cwd(),
		first = root(),
		second = root()
	const original = identityQuery.async
	new PresenceStore(first).list() // Start the shared worker before changing caller cwd.
	const store = new PresenceStore("notes")
	let changed = false
	vi.spyOn(identityQuery, "async").mockImplementation(async (request) => {
		const reply = await original(request)
		if (request.domain === "presence" && request.op === "prepare-write" && !changed) {
			changed = true
			process.chdir(second)
		}
		return reply
	})
	try {
		process.chdir(first)
		const entry = await store.writeAsync("bound to the caller", "relative", 1000)
		expect(readFileSync(join(first, "notes", entry.id + ".md"), "utf8")).toContain(entry.text)
		expect(store.list().entries).toEqual([])
		process.chdir(first)
		expect(store.read(entry.id)).toEqual(entry)
	} finally {
		process.chdir(initial)
	}
})

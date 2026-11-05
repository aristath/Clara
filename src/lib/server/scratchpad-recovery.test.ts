import {
	appendFileSync,
	linkSync,
	mkdtempSync,
	mkdirSync,
	readFileSync,
	readdirSync,
	renameSync,
	rmSync,
	statSync,
	symlinkSync,
	writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, expect, it, vi } from "vitest"
import { domainTransport as workspaceQuery } from "./core/domain-client.ts"
import { GoTransportError } from "./core/go-engine.ts"
import { readScratchpadFile, readScratchpadJson, writeScratchpadFile, writeScratchpadJson } from "./scratchpad.ts"

const roots: string[] = []
function root() {
	const path = mkdtempSync(join(tmpdir(), "clara-scratchpad-recovery-"))
	roots.push(path)
	return path
}
afterEach(() => {
	vi.restoreAllMocks()
	for (const path of roots.splice(0)) rmSync(path, { recursive: true, force: true })
})

it.each(["overwrite", "append", "json"] as const)(
	"recovers %s after repeated completed replies are lost",
	async (mode) => {
		const directory = root(),
			path = join(directory, "file")
		writeFileSync(path, "base")
		const inode = statSync(path).ino
		const original = workspaceQuery.async
		let interruptions = 2
		vi.spyOn(workspaceQuery, "async").mockImplementation(async (request) => {
			const value = await original(request)
			if (
				request.domain === "scratchpad" &&
				String(request.op).startsWith("write") &&
				request.before &&
				interruptions-- > 0
			) {
				throw new GoTransportError("Completed write reply lost")
			}
			return value
		})
		const value =
			mode === "json"
				? await writeScratchpadJson("file", { rows: [0, false, null], text: "α🐶" }, { root: directory })
				: await writeScratchpadFile("file", "α🐶", { root: directory, mode })
		expect(value.bytes).toBe(
			Buffer.byteLength(
				mode === "json" ? JSON.stringify({ rows: [0, false, null], text: "α🐶" }, null, 2) + "\n" : "α🐶",
			),
		)
		expect(readFileSync(path, "utf8")).toBe(
			mode === "append"
				? "baseα🐶"
				: mode === "json"
					? JSON.stringify({ rows: [0, false, null], text: "α🐶" }, null, 2) + "\n"
					: "α🐶",
		)
		if (mode === "append") expect(statSync(path).ino).toBe(inode)
		expect(readdirSync(directory)).toEqual(["file"])
	},
)
it("completes a partial UTF8 append after connection loss without repeating its prefix", async () => {
	const directory = root(),
		path = join(directory, "file")
	writeFileSync(path, "base")
	const original = workspaceQuery.async
	let injected = false
	vi.spyOn(workspaceQuery, "async").mockImplementation(async (request) => {
		if (request.domain === "scratchpad" && request.op === "write" && request.before && !injected) {
			injected = true
			appendFileSync(path, Buffer.from("α🐶tail").subarray(0, 4))
			throw new GoTransportError("Writer connection lost after partial append")
		}
		return original(request)
	})
	await writeScratchpadFile("file", "α🐶tail", { root: directory, mode: "append" })
	expect(readFileSync(path, "utf8")).toBe("baseα🐶tail")
})
it("orders concurrent appends through hard links while an earlier owner request is lost", async () => {
	const directory = root(),
		path = join(directory, "file")
	writeFileSync(path, "")
	linkSync(path, join(directory, "alias"))
	const original = workspaceQuery.async
	let injected = false,
		other: Promise<unknown> | undefined
	vi.spyOn(workspaceQuery, "async").mockImplementation(async (request) => {
		if (request.domain === "scratchpad" && request.op === "write" && request.before && !injected) {
			injected = true
			other = writeScratchpadFile("alias", "same", { root: directory, mode: "append" })
			throw new GoTransportError("Connection lost before append")
		}
		return original(request)
	})
	await writeScratchpadFile("file", "same", { root: directory, mode: "append" })
	await other
	expect(readFileSync(path, "utf8")).toBe("samesame")
})
it("serializes two dangling links to the same newly created append target", async () => {
	const directory = root()
	symlinkSync("file", join(directory, "a"))
	symlinkSync("file", join(directory, "b"))
	await Promise.all(
		Array.from({ length: 20 }, (_, i) =>
			writeScratchpadFile(i % 2 ? "a" : "b", `${i}\n`, { root: directory, mode: "append" }),
		),
	)
	expect(
		readFileSync(join(directory, "file"), "utf8")
			.trim()
			.split("\n")
			.map(Number)
			.sort((a, b) => a - b),
	).toEqual(Array.from({ length: 20 }, (_, i) => i))
})
it("preserves a foreign replacement instead of replaying an interrupted append over it", async () => {
	const directory = root(),
		path = join(directory, "file")
	writeFileSync(path, "base")
	const original = workspaceQuery.async
	let injected = false
	vi.spyOn(workspaceQuery, "async").mockImplementation(async (request) => {
		const value = await original(request)
		if (request.domain === "scratchpad" && request.op === "write" && request.before && !injected) {
			injected = true
			writeFileSync(join(directory, "foreign"), "keep")
			renameSync(join(directory, "foreign"), path)
			throw new GoTransportError("Reply lost after foreign replacement")
		}
		return value
	})
	await expect(writeScratchpadFile("file", "tail", { root: directory, mode: "append" })).rejects.toThrow(
		/current files were preserved/,
	)
	expect(readFileSync(path, "utf8")).toBe("keep")
	expect((await readScratchpadFile("file", { root: directory })).content).toBe("keep")
	await writeScratchpadFile("healthy", "ok", { root: directory })
})
it("keeps JavaScript JSON hooks, literal nulls and special-number reads", async () => {
	const directory = root()
	let calls = 0
	await writeScratchpadJson(
		"file",
		{
			toJSON() {
				calls++
				return { when: new Date("2026-11-02T10:00Z"), zero: 0, flag: false, none: null }
			},
		},
		{ root: directory },
	)
	expect(calls).toBe(1)
	expect(await readScratchpadJson("file", { root: directory })).toEqual({
		when: "2026-11-02T10:00:00.000Z",
		zero: 0,
		flag: false,
		none: null,
	})
	writeFileSync(join(directory, "file"), '{"large":1e309,"zero":-0}')
	const value = (await readScratchpadJson("file", { root: directory })) as { large: number; zero: number }
	expect(value.large).toBe(Infinity)
	expect(Object.is(value.zero, -0)).toBe(true)
})

it("normalizes numeric spellings and retains Node modification timestamps", async () => {
	const directory = root(),
		path = join(directory, "file")
	writeFileSync(path, "abcdef")
	expect((await readScratchpadFile("file", { root: directory, maxBytes: "3" as never })).content).toBe("abc")
	const { listScratchpad } = await import("./scratchpad.ts")
	const { utimesSync } = await import("node:fs")
	for (const milliseconds of [0, 0.1, 0.499, 0.5, 0.501, 1.1, 1000.0001, 1000.499, 1000.5, 1000.999]) {
		utimesSync(path, milliseconds / 1000, milliseconds / 1000)
		const [entry] = await listScratchpad("", { root: directory, limit: "1" as never })
		expect(entry.updated_at).toBe(statSync(path).mtime.toISOString())
	}
})

it("never turns a missing required content value into an empty overwrite", async () => {
	const directory = root(),
		path = join(directory, "file")
	writeFileSync(path, "keep")
	await expect(writeScratchpadFile("file", undefined as never, { root: directory })).rejects.toBeInstanceOf(TypeError)
	expect(readFileSync(path, "utf8")).toBe("keep")
})

it("retains an uncertain append while its original directory is temporarily unavailable", async () => {
	const outer = root(),
		directory = join(outer, "data"),
		held = join(outer, "held")
	mkdirSync(directory)
	writeFileSync(join(directory, "file"), "base")
	const original = workspaceQuery.async
	let injected = false,
		repaired = false
	vi.spyOn(workspaceQuery, "async").mockImplementation(async (request) => {
		const value = await original(request)
		const reply = value as { retryable?: boolean; published?: boolean }
		if (injected && !repaired && request.recovering && reply.retryable) {
			expect(reply.published).toBe(true)
			expect(readdirSync(outer)).toEqual(["held"])
			renameSync(held, directory)
			repaired = true
		}
		if (request.domain === "scratchpad" && request.op === "write" && request.before && !injected) {
			injected = true
			renameSync(directory, held)
			throw new GoTransportError("Append reply lost while storage was moved")
		}
		return value
	})
	await writeScratchpadFile("file", "tail", { root: directory, mode: "append" })
	expect(repaired).toBe(true)
	expect(readFileSync(join(directory, "file"), "utf8")).toBe("basetail")
})
it("preserves a replacement parent directory before a pending overwrite", async () => {
	const directory = root(),
		parent = join(directory, "sub")
	mkdirSync(parent)
	const original = workspaceQuery.async
	let changed = false
	vi.spyOn(workspaceQuery, "async").mockImplementation((request) => {
		if (request.domain === "scratchpad" && request.op === "write" && request.before && !changed) {
			changed = true
			renameSync(parent, join(directory, "old"))
			mkdirSync(parent)
			writeFileSync(join(parent, "foreign"), "keep")
		}
		return original(request)
	})
	await expect(writeScratchpadFile("sub/file", "intent", { root: directory })).rejects.toThrow(
		/current files were preserved/,
	)
	expect(readdirSync(parent)).toEqual(["foreign"])
	expect(readFileSync(join(parent, "foreign"), "utf8")).toBe("keep")
})

it("orders a lost symlink append after a queued overwrite without racing its alias", async () => {
	const directory = root(),
		path = join(directory, "file")
	writeFileSync(path, "old")
	symlinkSync("file", join(directory, "alias"))
	function barrier() {
		let resolve!: () => void
		const promise = new Promise<void>((r) => {
			resolve = r
		})
		return { promise, resolve }
	}
	const overwriteReady = barrier(),
		releaseOverwrite = barrier(),
		appendStarted = barrier(),
		aliasStarted = barrier()
	const original = workspaceQuery.async
	let held = false,
		injected = false,
		aliasCompleted = false,
		other: Promise<unknown> | undefined
	vi.spyOn(workspaceQuery, "async").mockImplementation(async (request) => {
		if (request.domain !== "scratchpad") return original(request)
		if (request.op === "write" && request.mode === "overwrite" && request.before && !held) {
			held = true
			overwriteReady.resolve()
			await releaseOverwrite.promise
		}
		if (request.op === "write" && request.mode === "append" && request.path === "file" && !request.before)
			appendStarted.resolve()
		if (request.op === "write" && request.path === "alias") aliasStarted.resolve()
		if (
			request.op === "write" &&
			request.mode === "append" &&
			request.path === "file" &&
			request.before &&
			!injected
		) {
			injected = true
			other = writeScratchpadFile("alias", "same", { root: directory, mode: "append" }).then(() => {
				aliasCompleted = true
			})
			await aliasStarted.promise
			await new Promise<void>((resolve) => setImmediate(resolve))
			expect(aliasCompleted).toBe(false)
			throw new GoTransportError("Connection lost after a queued overwrite")
		}
		return original(request)
	})
	const overwrite = writeScratchpadFile("file", "base", { root: directory, mode: "overwrite" })
	await overwriteReady.promise
	const append = writeScratchpadFile("file", "same", { root: directory, mode: "append" })
	await appendStarted.promise
	releaseOverwrite.resolve()
	await overwrite
	await append
	await other
	expect(readFileSync(path, "utf8")).toBe("basesamesame")
})

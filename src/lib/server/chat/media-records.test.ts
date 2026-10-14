import * as fs from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { MediaCatalog, MediaPublishedError, type MediaRecord } from "./media-records"

vi.mock("node:fs", async (original) => {
	const actual = await original<typeof import("node:fs")>()
	return {
		...actual,
		renameSync: vi.fn(actual.renameSync),
		rmSync: vi.fn(actual.rmSync),
		readFileSync: vi.fn(actual.readFileSync),
		fsyncSync: vi.fn(actual.fsyncSync),
		watch: vi.fn(actual.watch),
	}
})

let directory: string, catalog: MediaCatalog
const changed = vi.fn()
const record = (id = "image"): MediaRecord => ({
	id,
	storageKey: `${id}.png`,
	filename: "Clara.png",
	mimeType: "image/png",
	sizeBytes: 3,
	sha256: "hash",
	width: 100,
	height: 200,
	source: "legacy-source",
	createdAt: 123,
	description: "Seated",
	people: ["Clara"],
	tags: ["identity-seed"],
	provenance: { tool: "generate_image", parameters: { nested: { unknown: null } } },
	futureField: false,
})

beforeEach(async () => {
	const actual = await vi.importActual<typeof import("node:fs")>("node:fs")
	vi.mocked(fs.renameSync).mockImplementation(actual.renameSync)
	vi.mocked(fs.rmSync).mockImplementation(actual.rmSync)
	vi.mocked(fs.readFileSync).mockImplementation(actual.readFileSync)
	vi.mocked(fs.fsyncSync).mockImplementation(actual.fsyncSync)
	vi.mocked(fs.watch).mockImplementation(actual.watch)
	changed.mockClear()
	directory = fs.mkdtempSync(join(tmpdir(), "clara-media-records-"))
	catalog = new MediaCatalog(directory, changed)
})
afterEach(async () => {
	catalog.close()
	const actual = await vi.importActual<typeof import("node:fs")>("node:fs")
	actual.rmSync(directory, { recursive: true, force: true })
	vi.restoreAllMocks()
})

it("persists private complete records, isolates returned objects, and retains missing-media entries after restart", () => {
	catalog.create(record())
	expect(catalog.get("image")).toEqual(record())
	expect(changed).toHaveBeenCalledOnce()
	const copy = catalog.get("image")!
	copy.tags.push("changed")
	expect(catalog.get("image")!.tags).toEqual(["identity-seed"])
	catalog.close()
	catalog = new MediaCatalog(directory)
	expect(catalog.list()).toEqual([record()])
	for (const name of ["image.meta.json", "image.meta.json.bak"])
		expect(fs.statSync(join(directory, name)).mode & 0o777).toBe(0o600)
})

it("keeps independent concurrent patches and unknown metadata without replacing bytes or identity", async () => {
	catalog.create(record())
	fs.writeFileSync(join(directory, "image.png"), "png")
	await Promise.all([
		Promise.resolve().then(() => catalog.update("image", { filename: "renamed.png" })),
		Promise.resolve().then(() => catalog.update("image", { description: "Standing", people: [] })),
		Promise.resolve().then(() => catalog.update("image", { tags: ["calm"] })),
	])
	expect(catalog.get("image")).toEqual({
		...record(),
		filename: "renamed.png",
		description: "Standing",
		people: [],
		tags: ["calm"],
	})
	expect(fs.readFileSync(join(directory, "image.png"), "utf8")).toBe("png")
})

it("does not reread unchanged sidecars on repeated queries", () => {
	catalog.create(record())
	catalog.list()
	vi.mocked(fs.readFileSync).mockClear()
	for (let i = 0; i < 10; i++) {
		catalog.list()
		catalog.get("image")
	}
	expect(fs.readFileSync).not.toHaveBeenCalled()
})

it("refreshes external edits, new entries and removals even when filesystem watches are unavailable", () => {
	vi.mocked(fs.watch).mockImplementation(() => {
		throw new Error("No watches")
	})
	catalog.create(record())
	catalog.list()
	const clock = vi.spyOn(Date, "now")
	let now = Date.now()
	clock.mockImplementation(() => now)
	fs.writeFileSync(catalog.path("image"), JSON.stringify({ ...record(), description: "External edit" }))
	fs.writeFileSync(catalog.path("other"), JSON.stringify(record("other")))
	now += 1001
	expect(catalog.list().map((item) => item.description)).toEqual(["External edit", "Seated"])
	fs.rmSync(catalog.path("other"))
	now += 1001
	expect(catalog.list().map((item) => item.id)).toEqual(["image"])
})

it("publishes a notification for external sidecar changes", async () => {
	catalog.create(record())
	catalog.list()
	await new Promise((resolve) => setTimeout(resolve, 20))
	changed.mockClear()
	fs.writeFileSync(catalog.path("image"), JSON.stringify({ ...record(), description: "Edited externally" }))
	await vi.waitFor(() => expect(changed).toHaveBeenCalled())
	expect(catalog.list()[0].description).toBe("Edited externally")
})

it("uses last-good memory and backup recovery without altering damaged files, then notices repair", () => {
	catalog.create(record())
	catalog.update("image", { description: "Latest" })
	fs.writeFileSync(catalog.path("image"), "damaged private prompt")
	const warning = vi.spyOn(console, "warn").mockImplementation(() => undefined)
	expect(catalog.get("image")?.description).toBe("Latest")
	catalog.close()
	catalog = new MediaCatalog(directory)
	expect(catalog.list()).toEqual([record()])
	expect(fs.readFileSync(catalog.path("image"), "utf8")).toBe("damaged private prompt")
	expect(warning.mock.calls.flat().join(" ")).not.toContain("private prompt")
	fs.writeFileSync(catalog.path("image"), JSON.stringify({ ...record(), description: "Repaired" }))
	expect(catalog.get("image")?.description).toBe("Repaired")
})

it("isolates an unrecoverable item and does not overwrite its damaged files", () => {
	catalog.create(record("healthy"))
	fs.writeFileSync(catalog.path("damaged"), "bad")
	fs.writeFileSync(`${catalog.path("damaged")}.bak`, "bad backup")
	vi.spyOn(console, "warn").mockImplementation(() => undefined)
	expect(catalog.list().map((item) => item.id)).toEqual(["healthy"])
	expect(catalog.update("damaged", { description: "Replacement" })).toBeNull()
	expect(fs.readFileSync(catalog.path("damaged"), "utf8")).toBe("bad")
})

it("retains the valid record after a failed replacement and permits retry", async () => {
	catalog.create(record())
	const actual = await vi.importActual<typeof import("node:fs")>("node:fs")
	vi.mocked(fs.renameSync).mockImplementation((from, to) => {
		if (to === catalog.path("image")) throw new Error("Replacement failed")
		actual.renameSync(from, to)
	})
	expect(() => catalog.update("image", { description: "Lost" })).toThrow("Replacement failed")
	expect(catalog.get("image")).toEqual(record())
	vi.mocked(fs.renameSync).mockImplementation(actual.renameSync)
	catalog.update("image", { description: "Retried" })
	expect(catalog.get("image")?.description).toBe("Retried")
})

it("reports publication correctly if the directory flush fails after replacement", async () => {
	catalog.create(record())
	const actual = await vi.importActual<typeof import("node:fs")>("node:fs")
	let directories = 0
	vi.mocked(fs.fsyncSync).mockImplementation((fd) => {
		if (actual.fstatSync(fd).isDirectory() && ++directories === 2) throw new Error("Directory flush failed")
		actual.fsyncSync(fd)
	})
	expect(() => catalog.update("image", { description: "Applied" })).toThrow(MediaPublishedError)
	expect(catalog.get("image")?.description).toBe("Applied")
	expect(changed).toHaveBeenCalledTimes(2)
})

it("keeps a newly published record recoverable when its final directory flush fails", async () => {
	const actual = await vi.importActual<typeof import("node:fs")>("node:fs")
	vi.mocked(fs.fsyncSync).mockImplementation((fd) => {
		if (actual.fstatSync(fd).isDirectory()) throw new Error("Flush failed")
		actual.fsyncSync(fd)
	})
	expect(() => catalog.create(record())).toThrow(MediaPublishedError)
	expect(catalog.get("image")).toEqual(record())
	catalog.close()
	catalog = new MediaCatalog(directory)
	expect(catalog.get("image")).toEqual(record())
})

it("finishes interrupted deletion after restart without reviving the backup", async () => {
	catalog.create(record())
	fs.writeFileSync(join(directory, "image.png"), "png")
	const actual = await vi.importActual<typeof import("node:fs")>("node:fs")
	vi.mocked(fs.rmSync).mockImplementation((path, options) => {
		if (path === join(directory, "image.png")) throw new Error("Temporarily busy")
		actual.rmSync(path, options)
	})
	expect(() => catalog.delete("image")).toThrow("Temporarily busy")
	expect(catalog.get("image")).toBeNull()
	// Even if the primary is damaged during recovery, the backup also records deletion.
	fs.writeFileSync(catalog.path("image"), "broken")
	catalog.close()
	catalog = new MediaCatalog(directory)
	vi.mocked(fs.rmSync).mockImplementation(actual.rmSync)
	vi.spyOn(console, "warn").mockImplementation(() => undefined)
	expect(catalog.list()).toEqual([])
	expect(fs.readdirSync(directory)).toEqual([])
	catalog.close()
	catalog = new MediaCatalog(directory)
	expect(catalog.list()).toEqual([])
})

it("cleans up deletion when only the primary marker remains", () => {
	catalog.create(record())
	fs.writeFileSync(catalog.path("image"), JSON.stringify({ ...record(), deleted: true }))
	fs.rmSync(`${catalog.path("image")}.bak`)
	catalog.close()
	catalog = new MediaCatalog(directory)
	expect(catalog.list()).toEqual([])
	expect(fs.readdirSync(directory)).toEqual([])
})

it("rejects path traversal, symlinked records and cross-directory storage keys", () => {
	expect(catalog.get("../private")).toBeNull()
	expect(() => catalog.create({ ...record(), storageKey: "../private.png" })).toThrow()
	expect(() => catalog.create({ ...record(), id: "../other" })).toThrow()
	fs.writeFileSync(join(directory, "outside.json"), JSON.stringify(record()))
	fs.symlinkSync(join(directory, "outside.json"), catalog.path("image"))
	vi.spyOn(console, "warn").mockImplementation(() => undefined)
	expect(catalog.get("image")).toBeNull()
	expect(catalog.get("outside")).toBeNull()
})

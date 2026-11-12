import * as fs from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { recordedMediaAdapters, requestedMediaPrompt, type MediaRecord } from "./media-records"
import { mediaCatalog, visibleMediaRecords } from "./media-catalog"
const state = vi.hoisted(() => ({ root: "" }))
vi.mock("../core/users", async (original) => {
	const actual = await original<typeof import("../core/users")>()
	return { ...actual, currentUserId: () => "records", DEFAULT_USER_ID: "main", userDataDir: () => state.root }
})

vi.mock("node:fs", async (original) => {
	const actual = await original<typeof import("node:fs")>()
	return {
		...actual,
		watch: vi.fn(actual.watch),
	}
})

let directory: string, catalog: ReturnType<typeof mediaCatalog>
const path = (id: string) => join(directory, `${id}.meta.json`)
const seed = (record: MediaRecord) => {
	fs.mkdirSync(directory, { recursive: true })
	fs.writeFileSync(path(record.id), JSON.stringify(record), { flag: "wx" })
}
const records = () => visibleMediaRecords().map(({ record }) => record)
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
	vi.mocked(fs.watch).mockImplementation(actual.watch)
	state.root = fs.mkdtempSync(join(tmpdir(), "clara-media-records-"))
	directory = join(state.root, "assets")
	catalog = mediaCatalog()
})
afterEach(async () => {
	catalog.close()
	const actual = await vi.importActual<typeof import("node:fs")>("node:fs")
	actual.rmSync(state.root, { recursive: true, force: true })
	vi.restoreAllMocks()
})

it("loads complete records, isolates returned objects, and retains missing-media entries after restart", () => {
	seed(record())
	expect(catalog.get("image")).toEqual(record())
	const copy = catalog.get("image")!
	copy.tags.push("changed")
	expect(catalog.get("image")!.tags).toEqual(["identity-seed"])
	catalog.close()
	catalog = mediaCatalog()
	expect(records()).toEqual([record()])
})

it("keeps independent concurrent patches and unknown metadata without replacing bytes or identity", async () => {
	seed(record())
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

it("refreshes external edits, new entries and removals even when filesystem watches are unavailable", () => {
	vi.mocked(fs.watch).mockImplementation(() => {
		throw new Error("No watches")
	})
	seed(record())
	records()
	const clock = vi.spyOn(Date, "now")
	let now = Date.now()
	clock.mockImplementation(() => now)
	fs.writeFileSync(path("image"), JSON.stringify({ ...record(), description: "External edit" }))
	fs.writeFileSync(path("other"), JSON.stringify(record("other")))
	now += 1001
	expect(records().map((item) => item.description)).toEqual(["External edit", "Seated"])
	fs.rmSync(path("other"))
	now += 1001
	expect(records().map((item) => item.id)).toEqual(["image"])
})

it("invalidates cached records when an external sidecar changes", async () => {
	seed(record())
	records()
	await new Promise((resolve) => setTimeout(resolve, 20))
	fs.writeFileSync(path("image"), JSON.stringify({ ...record(), description: "Edited externally" }))
	await vi.waitFor(() => expect(records()[0].description).toBe("Edited externally"))
	expect(records()[0].description).toBe("Edited externally")
})
it("excludes damaged metadata and notices an explicit repair", () => {
	seed(record())
	catalog.update("image", { description: "Latest" })
	fs.writeFileSync(path("image"), "damaged private prompt")
	expect(catalog.get("image")).toBeNull()
	catalog.close()
	catalog = mediaCatalog()
	expect(records()).toEqual([])
	expect(fs.readFileSync(path("image"), "utf8")).toBe("damaged private prompt")
	fs.writeFileSync(path("image"), JSON.stringify({ ...record(), description: "Repaired" }))
	expect(catalog.get("image")?.description).toBe("Repaired")
})

it("isolates an unrecoverable item and does not overwrite its damaged files", () => {
	seed(record("healthy"))
	fs.writeFileSync(path("damaged"), "bad")
	expect(records().map((item) => item.id)).toEqual(["healthy"])
	expect(catalog.update("damaged", { description: "Replacement" })).toBeNull()
	expect(fs.readFileSync(path("damaged"), "utf8")).toBe("bad")
})

// Publication fault injection and interrupted-byte deletion are tested in
// packages/media/catalog_test.go, where the filesystem operations now execute.

it("cleans up deletion when only the primary marker remains", () => {
	seed(record())
	fs.writeFileSync(path("image"), JSON.stringify({ ...record(), deleted: true }))
	catalog.close()
	catalog = mediaCatalog()
	expect(records()).toEqual([])
	expect(fs.readdirSync(directory)).toEqual([])
})

it("rejects path traversal, symlinked records and cross-directory storage keys", () => {
	expect(catalog.get("../private")).toBeNull()
	seed({ ...record("bad-key"), storageKey: "../private.png" })
	expect(catalog.get("bad-key")).toBeNull()
	fs.writeFileSync(path("bad-id"), JSON.stringify({ ...record("bad-id"), id: "../other" }), { flag: "wx" })
	expect(catalog.get("bad-id")).toBeNull()
	fs.writeFileSync(join(directory, "outside.json"), JSON.stringify(record()))
	fs.symlinkSync(join(directory, "outside.json"), path("image"))
	expect(catalog.get("image")).toBeNull()
	expect(catalog.get("outside")).toBeNull()
})

it("uses the original edit instruction instead of the expanded image prompt", () => {
	expect(
		requestedMediaPrompt({
			tool: "edit_image",
			prompt: "Make the sky blue\n\nArt Deco watercolor style",
			parameters: { instruction: "Make the sky blue" },
		}),
	).toBe("Make the sky blue")
})

it("exposes recorded adapter settings without leaking catalog sources or private fields", () => {
	const style = {
		id: "ink",
		name: "Ink wash",
		filename: "ink.safetensors",
		strength: 0.8,
		source: { secret: "PRIVATE" },
	}
	expect(
		recordedMediaAdapters({
			tool: "generate_image",
			parameters: {
				adapters: [style, { id: "disabled", strength: 0 }, null],
				style,
				reid: { filename: "identity.safetensors", strength: 0.7, private_context: "PRIVATE" },
			},
		}),
	).toEqual([
		{ id: "ink", name: "Ink wash", filename: "ink.safetensors", strength: 0.8 },
		{ name: "identity.safetensors", filename: "identity.safetensors", strength: 0.7 },
	])
	expect(recordedMediaAdapters({ tool: "generate_image", parameters: { style } })).toEqual([
		{ id: "ink", name: "Ink wash", filename: "ink.safetensors", strength: 0.8 },
	])
	expect(recordedMediaAdapters({ tool: "generate_image", parameters: { adapters: [] } })).toEqual([])
	expect(recordedMediaAdapters({ tool: "generate_image" })).toBeNull()
})

import { mkdtemp, mkdir, rm, writeFile, readFile, readdir } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { beforeEach, afterEach, expect, it, vi } from "vitest"

const state = vi.hoisted(() => ({
	root: "",
}))
vi.mock("../core/users", async (original) => {
	const actual = await original<typeof import("../core/users")>()
	return { ...actual, userDataDir: () => join(state.root, actual.currentUserId()) }
})
import { mediaCatalog, visibleMediaRecords } from "../chat/media-catalog"
import { MediaCatalog } from "../chat/media-records"
import { runWithUserContext } from "../core/users"
import { saveAssetBuffer, renameAsset, getAssetPath, deleteAsset, inheritedMediaNsfw } from "../chat/assets"
import { mediaTools } from "./media"
import { toolResultToText, type ToolResult } from "./types"
import { resultContextBudget } from "./result-context"
import { materializeToolResult } from "../chat/tool-result-files"

const call = async (name: string, args: Record<string, unknown>, user = "alice") =>
	runWithUserContext(user, () => mediaTools.find((tool) => tool.name === name)!.execute(args)) as Promise<ToolResult>
const save = (filename: string, source = "tool") =>
	runWithUserContext("alice", () =>
		saveAssetBuffer(Buffer.from(filename), {
			filename,
			mimeType: filename.endsWith(".png") ? "image/png" : "text/plain",
			source,
		}),
	)

beforeEach(async () => {
	state.root = await mkdtemp(join(tmpdir(), "clara-media-tools-"))
})
afterEach(async () => {
	await rm(state.root, { recursive: true, force: true })
})

it("lists actual owned files with Unicode search, filters, deterministic paging and empty results", async () => {
	const image = await save("Κόσμος.png")
	const upload = await save("uploaded.txt", "upload")
	await save("notes.txt")
	runWithUserContext("alice", () => {
		for (const { record } of visibleMediaRecords()) mediaCatalog().update(record.id, { createdAt: 1000 })
	})
	const page = await call("media_list", { limit: 1 })
	expect(page.data).toMatchObject({ total: 3, next_offset: 1 })
	const next = await call("media_list", { offset: 1, limit: 2 })
	expect(next.data).toMatchObject({ next_offset: null })
	const ids = [...(page.data!.items as { id: string }[]), ...(next.data!.items as { id: string }[])].map(
		(item) => item.id,
	)
	expect(new Set(ids).size).toBe(3)
	expect(
		(await call("media_list", { search: "ΚΟ\u0301ΣΜΟΣ", kind: "image", source: "generated" })).data,
	).toMatchObject({
		total: 1,
		items: [{ id: image.id }],
	})
	expect((await call("media_list", { source: "uploaded" })).data).toMatchObject({
		total: 1,
		items: [{ id: upload.id }],
	})
	expect((await call("media_list", { search: "missing" })).data).toMatchObject({
		total: 0,
		items: [],
		next_offset: null,
	})
	expect((await call("media_list", {}, "bob")).data).toMatchObject({ total: 0, items: [] })
})

it("returns generation details on request after rename and a catalogue reopen, scoped to the owner", async () => {
	const asset = await runWithUserContext("alice", () =>
		saveAssetBuffer(Buffer.from("image"), {
			filename: "generated.png",
			mimeType: "image/png",
			source: "tool",
			provenance: {
				tool: "edit_image",
				prompt: "Make it blue",
				job_id: "clara-job",
				backend_job_id: "image-job",
				session_id: "chat",
				parameters: { seed: 42 },
			},
		}),
	)
	await expect(
		runWithUserContext("alice", () =>
			saveAssetBuffer(Buffer.from("replacement"), {
				id: asset.id,
				filename: "generated.png",
				mimeType: "image/png",
			}),
		),
	).rejects.toThrow()
	expect(await readFile(runWithUserContext("alice", () => getAssetPath(asset.id))!, "utf8")).toBe("image")
	runWithUserContext("alice", () => renameAsset(asset.id, "Blue.png"))
	const reopened = new MediaCatalog(join(state.root, "alice", "assets"))
	expect(reopened.get(asset.id)?.provenance?.prompt).toBe("Make it blue")
	reopened.close()
	const details = await call("media_get", { id: asset.id, include_generation: true })
	expect((await call("media_get", { id: asset.id })).data).toEqual({
		id: asset.id,
		filename: "Blue.png",
		description: "",
		people: [],
		tags: [],
		path: join(state.root, "alice", "assets", asset.id + ".png"),
		url: asset.url,
	})
	expect(details).toMatchObject({
		ok: true,
		data: {
			filename: "Blue.png",
			path: join(state.root, "alice", "assets", asset.id + ".png"),
			prompt: "Make it blue",
			tool: "edit_image",
			job_id: "clara-job",
			session_id: "chat",
			generation_parameters: { seed: 42 },
			datetime: new Date(asset.createdAt!).toISOString(),
		},
	})
	expect(details.data).not.toHaveProperty("sha256")
	expect((await call("media_get", { id: asset.id }, "bob")).ok).toBe(false)
	const cleanup = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(null, { status: 404 }))
	try {
		expect(await runWithUserContext("alice", () => deleteAsset(asset.id))).toBe(true)
	} finally {
		cleanup.mockRestore()
	}
	expect((await call("media_get", { id: asset.id, include_generation: true })).ok).toBe(false)
})

it("keeps a 100-image inventory inline with complete IDs and filenames", async () => {
	for (let index = 0; index < 100; index++) await save(`${10900 + index}.png`, "upload")
	const result = await call("media_list", { kind: "image", limit: 100 })
	const items = result.data!.items as { id: string; filename: string }[]
	expect(items).toHaveLength(100)
	expect(new Set(items.map((item) => item.id)).size).toBe(100)
	for (const item of items) expect(Object.keys(item).sort()).toEqual(["filename", "id"])
	expect(Object.keys(result.data!).sort()).toEqual(["items", "next_offset", "total"])
	const text = toolResultToText(result)
	const budget = resultContextBudget(250_000)
	const rendered = materializeToolResult({
		sessionId: "chat",
		toolCallId: "inventory",
		resultId: "job:inventory:result",
		result: text,
		maxContextBytes: budget,
	})
	expect(rendered.contextResult).toContain(text)
	expect(rendered.contextResult).not.toContain("Output omitted")
	expect(Buffer.byteLength(rendered.contextResult)).toBeLessThanOrEqual(budget)
})

it("rolls back the asset row and removes copied bytes when provenance cannot be saved", async () => {
	const parameters: Record<string, unknown> = {}
	parameters.self = parameters
	await expect(
		runWithUserContext("alice", () =>
			saveAssetBuffer(Buffer.from("image"), {
				filename: "generated.png",
				mimeType: "image/png",
				provenance: { tool: "generate_image", parameters },
			}),
		),
	).rejects.toThrow()
	expect((await call("media_list", {})).data).toMatchObject({ items: [], total: 0 })
	expect(
		await readdir(join(state.root, "alice", "assets")).catch((error: NodeJS.ErrnoException) => {
			if (error.code === "ENOENT") return []
			throw error
		}),
	).toEqual([])
})

it("reports unknown provenance as null for legacy uploads and saves arbitrary files without changing the source", async () => {
	const old = await save("old.txt", "upload")
	expect((await call("media_get", { id: old.id, include_generation: true })).data).toMatchObject({
		prompt: null,
		tool: null,
		job_id: null,
		session_id: null,
		generation_parameters: null,
	})
	const path = join(state.root, "source.txt")
	await writeFile(path, "source")
	const result = (await runWithUserContext("alice", () =>
		mediaTools
			.find((t) => t.name === "save_media")!
			.execute({ path }, { parentJobId: "publish-job", sessionId: "session" }),
	)) as ToolResult
	const details = await call("media_get", { id: result.data!.id, include_generation: true })
	expect(details.data).toMatchObject({
		job_id: "publish-job",
		session_id: "session",
		prompt: null,
		tool: "save_media",
		generation_parameters: { path },
	})
	expect(await readFile(path, "utf8")).toBe("source")
	expect(await readFile(details.data!.path as string, "utf8")).toBe("source")
})

it("includes breathing presets and reads provenance without decoding even incomplete audio", async () => {
	const dir = join(state.root, "alice", "breathing-presets")
	await mkdir(dir, { recursive: true })
	await writeFile(join(dir, "calm.wav"), "partial audio")
	await writeFile(
		join(dir, "calm.json"),
		JSON.stringify({
			description: "Calm breaths",
			createdAt: "2026-10-12T00:00:00Z",
			jobId: "breathing-job",
			sessionId: "breathing-chat",
			modelRevision: "pinned",
			adapter: "slow",
		}),
	)
	await writeFile(join(dir, "calm.wav.label.json"), JSON.stringify({ displayName: "Relaxed.wav" }))
	expect((await call("media_list", { kind: "audio", source: "generated" })).data).toMatchObject({
		total: 1,
		items: [{ id: "breathing:calm.wav", filename: "Relaxed.wav" }],
	})
	expect((await call("media_get", { id: "breathing:calm.wav", include_generation: true })).data).toMatchObject({
		path: join(dir, "calm.wav"),
		datetime: "2026-10-12T00:00:00.000Z",
		prompt: "Calm breaths",
		job_id: "breathing-job",
	})
	await call("media_update", {
		id: "breathing:calm.wav",
		description: "A peaceful recording",
		people: ["Clara"],
		tags: ["library-tag"],
	})
	const { renameMedia } = await import("../chat/media-library")
	await runWithUserContext("alice", () => renameMedia("breathing:calm.wav", "Calm again.wav"))
	expect((await call("media_get", { id: "breathing:calm.wav", include_generation: true })).data).toMatchObject({
		description: "A peaceful recording",
		people: ["Clara"],
		tags: ["library-tag"],
		filename: "Calm again.wav",
		prompt: "Calm breaths",
	})
	expect((await call("media_list", { search: "library-tag" })).data).toMatchObject({ total: 1 })
	expect(
		(
			await call("media_list", {
				tags: ["LIBRARY-TAG"],
				people: ["CLARA"],
				fields: ["id", "tags", "description", "prompt"],
			})
		).data!.items,
	).toEqual([
		{
			id: "breathing:calm.wav",
			tags: ["library-tag"],
			description: "A peaceful recording",
			prompt: "Calm breaths",
		},
	])
	expect((await call("media_list", { tags: ["library-tag"], people: ["Other"] })).data!.total).toBe(0)
	expect((await call("media_list", { search: "Clara" })).data).toMatchObject({ total: 1 })
	await writeFile(join(dir, "calm.json"), "broken metadata")
	expect((await call("media_get", { id: "breathing:calm.wav", include_generation: true })).data).toMatchObject({
		prompt: null,
	})
	expect((await call("media_list", { source: "uploaded" })).data).toMatchObject({ total: 0 })
})

it("rejects invalid arguments and cancellation before reading the library", async () => {
	for (const args of [
		{ limit: 0 },
		{ limit: 101 },
		{ limit: 1.5 },
		{ offset: -1 },
		{ offset: Infinity },
		{ kind: "document" },
		{ source: "unknown" },
		{ search: {} },
	])
		await expect(call("media_list", args)).rejects.toThrow()
	await expect(call("media_get", { id: "" })).rejects.toThrow()
	await expect(call("media_get", { id: {} })).rejects.toThrow()
	await expect(call("media_get", { id: "breathing:../../secret" })).rejects.toThrow()
	await expect(
		mediaTools.find((t) => t.name === "media_list")!.execute({}, { signal: AbortSignal.abort() }),
	).rejects.toThrow()
	// A missing physical file retains its catalog metadata and path until deleted.
	const asset = await save("missing.txt")
	await rm(runWithUserContext("alice", () => getAssetPath(asset.id))!)
	expect((await call("media_get", { id: asset.id, include_generation: true })).ok).toBe(true)
})

it("saves free-text descriptions and person names persistently without changing media or provenance", async () => {
	const asset = await save("portrait.png", "upload")
	const description = "Clara by an olive tree.\nSketchlike linework, soft colors. <script>literal text</script>"
	expect(
		(await call("media_update", { id: asset.id, description, people: [" Clara ", "Aristath", "Clara"] })).data,
	).toEqual({ id: asset.id, description, people: ["Clara", "Aristath"], tags: [], nsfw: false })
	expect((await call("media_get", { id: asset.id })).data).toMatchObject({
		description,
		people: ["Clara", "Aristath"],
	})
	for (const search of ["OLIVE", "ARISTATH", "Clara"])
		expect((await call("media_list", { search })).data).toMatchObject({ total: 1, items: [{ id: asset.id }] })
	expect(await readFile(runWithUserContext("alice", () => getAssetPath(asset.id))!, "utf8")).toBe("portrait.png")
	expect((await call("media_get", { id: asset.id, include_generation: true })).data!.prompt).toBeNull()
	expect((await call("media_update", { id: asset.id, description: "stolen" }, "bob")).ok).toBe(false)
	for (const metadata of [
		{},
		{ description: null },
		{ people: "Clara" },
		{ people: [""] },
		{ people: [42] },
		{ description: "changed", people: [null] },
	])
		await expect(call("media_update", { id: asset.id, ...metadata })).rejects.toThrow()
	expect((await call("media_get", { id: asset.id })).data).toMatchObject({
		description,
		people: ["Clara", "Aristath"],
	})
	await call("media_update", { id: asset.id, description: "" })
	expect((await call("media_get", { id: asset.id })).data).toMatchObject({
		description: "",
		people: ["Clara", "Aristath"],
	})
	await call("media_update", { id: asset.id, people: [] })
	expect((await call("media_get", { id: asset.id })).data).toMatchObject({ description: "", people: [] })
})

it("starts new assets with empty editable metadata", async () => {
	const asset = await save("legacy.txt", "upload")
	expect((await call("media_get", { id: asset.id })).data).toMatchObject({ description: "", people: [] })
	await call("media_update", { id: asset.id, description: "Old upload", people: ["Clara"] })
	expect((await call("media_get", { id: asset.id })).data).toMatchObject({
		description: "Old upload",
		people: ["Clara"],
	})
})

it("persists arbitrary tags independently of people and descriptions", async () => {
	const asset = await save("identity.png", "upload")
	await call("media_update", { id: asset.id, description: "Standing with loose hair", people: ["Clara"] })
	expect((await call("media_get", { id: asset.id })).data).toMatchObject({
		description: "Standing with loose hair",
		people: ["Clara"],
		tags: [],
	})
	await call("media_update", { id: asset.id, tags: [" identity-seed ", "Κήπος", "identity-seed", "two words"] })
	expect((await call("media_get", { id: asset.id })).data).toMatchObject({
		description: "Standing with loose hair",
		people: ["Clara"],
		tags: ["identity-seed", "Κήπος", "two words"],
	})
	for (const search of ["IDENTITY-SEED", "ΚΗ\u0301ΠΟΣ", "two words"])
		expect((await call("media_list", { search })).data).toMatchObject({ total: 1, items: [{ id: asset.id }] })
	for (const tags of [null, "identity-seed", [42], [""], ["  "]])
		await expect(call("media_update", { id: asset.id, description: "overwritten", tags })).rejects.toThrow()
	expect((await call("media_get", { id: asset.id })).data).toMatchObject({
		description: "Standing with loose hair",
		tags: ["identity-seed", "Κήπος", "two words"],
	})
	expect((await call("media_update", { id: asset.id, tags: ["stolen"] }, "bob")).ok).toBe(false)
	await call("media_update", { id: asset.id, people: ["Someone"] })
	expect((await call("media_get", { id: asset.id })).data).toMatchObject({
		people: ["Someone"],
		tags: ["identity-seed", "Κήπος", "two words"],
	})
	await call("media_update", { id: asset.id, tags: [] })
	expect((await call("media_get", { id: asset.id })).data).toMatchObject({
		description: "Standing with loose hair",
		people: ["Someone"],
		tags: [],
	})
})

it("filters exact tags and people together, not incidental filename or description matches", async () => {
	const seed = await save("seed.png", "upload")
	const unrelated = await save("Clara-identity-seed.png", "upload")
	const other = await save("other.png", "upload")
	await call("media_update", {
		id: seed.id,
		tags: ["identity-seed", "Κόσμος", "warm, calm"],
		people: ["Clara", "Aristath"],
	})
	await call("media_update", {
		id: unrelated.id,
		description: "Clara identity-seed",
		tags: ["identity-seed-extra"],
		people: ["Clarabelle"],
	})
	await call("media_update", { id: other.id, tags: ["identity-seed"], people: ["Other"] })
	const filters = {
		tags: [" IDENTITY-SEED ", "ΚΟ\u0301ΣΜΟΣ", "warm, calm"],
		people: ["CLARA", "Aristath"],
		kind: "image",
		source: "uploaded",
	}
	expect((await call("media_list", filters)).data).toEqual({
		total: 1,
		next_offset: null,
		items: [{ id: seed.id, filename: "seed.png" }],
	})
	expect((await call("media_list", { ...filters, search: "missing" })).data!.total).toBe(0)
	expect((await call("media_list", { tags: ["identity"] })).data!.total).toBe(0)
	expect((await call("media_list", { tags: ["identity-seed"], people: ["Clara", "Other"] })).data!.total).toBe(0)
	expect((await call("media_list", filters, "bob")).data!.total).toBe(0)
	const first = await call("media_list", { tags: ["identity-seed"], limit: 1 })
	expect(first.data).toMatchObject({ total: 2, next_offset: 1 })
	const second = await call("media_list", { tags: ["identity-seed"], offset: 1, limit: 1 })
	expect(second.data).toMatchObject({ total: 2, next_offset: null })
	expect(second.data!.items).not.toEqual(first.data!.items)
	expect((await call("media_list", { tags: [], people: [] })).data!.total).toBe(3)
})

it("returns only selected fields, or all metadata, with provenance loaded on explicit request", async () => {
	const asset = await runWithUserContext("alice", () =>
		saveAssetBuffer(Buffer.from("pixels"), {
			filename: "generated.png",
			mimeType: "image/png",
			source: "tool",
			provenance: {
				tool: "generate_image",
				prompt: "A garden",
				backend_job_id: "backend",
				parameters: { seed: 42 },
			},
		}),
	)
	await call("media_update", {
		id: asset.id,
		description: "Clara under an olive tree",
		people: ["Clara"],
		tags: ["identity-seed"],
	})
	const expected = { id: asset.id, description: "Clara under an olive tree" }
	expect(
		(await call("media_get", { id: asset.id, fields: ["id", "description"], include_generation: true })).data,
	).toEqual(expected)
	expect((await call("media_list", { fields: ["id", "description"] })).data).toEqual({
		total: 1,
		next_offset: null,
		items: [expected],
	})
	expect((await call("media_get", { id: asset.id, fields: ["prompt"] })).data).toEqual({ prompt: "A garden" })
	expect((await call("media_list", { fields: ["prompt", "generation_parameters"] })).data!.items).toEqual([
		{ prompt: "A garden", generation_parameters: { seed: 42 } },
	])
	const all = (await call("media_get", { id: asset.id, fields: ["all"] })).data!
	expect(all).toMatchObject({
		...expected,
		filename: "generated.png",
		people: ["Clara"],
		tags: ["identity-seed"],
		backend_job_id: "backend",
		mimeType: "image/png",
		sizeBytes: 6,
		width: null,
		height: null,
		job_id: null,
	})
	expect(all.sha256).toMatch(/^[0-9a-f]{64}$/)
	expect(all.path).toBe(join(state.root, "alice", "assets", asset.id + ".png"))
	expect((await call("media_list", { fields: ["all"] })).data!.items).toEqual([all])
	expect((await call("media_get", { id: asset.id, fields: ["id", "id"] })).data).toEqual({ id: asset.id })
	expect((await call("media_get", { id: asset.id, fields: ["all"] }, "bob")).ok).toBe(false)
	for (const fields of [[], null, "all", ["unknown"], [12], ["all", "id"]]) {
		await expect(call("media_list", { fields })).rejects.toThrow()
		await expect(call("media_get", { id: asset.id, fields })).rejects.toThrow()
	}
	for (const filters of [{ tags: "identity-seed" }, { people: [""] }, { tags: [12] }, { people: null }])
		await expect(call("media_list", filters)).rejects.toThrow()
})

it("ranks by distinct keyword matches before limiting, preserving required filters and chosen fields", async () => {
	const best = await save("best.png", "upload")
	await call("media_update", {
		id: best.id,
		description: "Best seed",
		tags: ["identity-seed", "calm", "three-quarters", "underwear"],
		people: ["Clara"],
	})
	runWithUserContext("alice", () => mediaCatalog().update(best.id, { createdAt: 1 }))
	const second = await save("second.png", "upload")
	await call("media_update", { id: second.id, tags: ["identity-seed", "calm", "underwear"], people: ["Clara"] })
	for (let i = 0; i < 12; i++) {
		const asset = await save(`calm-${i}.png`, "upload")
		await call("media_update", { id: asset.id, tags: ["identity-seed", "calm", "CALM"], people: ["Clara"] })
	}
	const zero = await save("calm-underwear-three-quarters.png", "upload")
	await call("media_update", { id: zero.id, tags: ["identity-seed", "calm-extra"], people: ["Clara"] })
	const unscoped = await save("other.png", "upload")
	await call("media_update", { id: unscoped.id, tags: ["calm", "three-quarters", "underwear"], people: ["Clara"] })
	const query = {
		tags: ["identity-seed"],
		people: ["Clara"],
		keywords: [" CALM ", "calm", "three-quarters", "underwear"],
		kind: "image",
		source: "uploaded",
	}
	const result = (await call("media_list", query)).data!
	const items = result.items as { id: string; match_count: number; matched_keywords: string[] }[]
	expect(result).toMatchObject({ total: 14, next_offset: 10 })
	expect(items).toHaveLength(10)
	expect(items[0]).toMatchObject({
		id: best.id,
		match_count: 3,
		matched_keywords: ["calm", "three-quarters", "underwear"],
	})
	expect(items[1]).toMatchObject({ id: second.id, match_count: 2 })
	for (const item of items.slice(2)) expect(item.match_count).toBe(1)
	expect(
		(await call("media_list", { ...query, limit: 1, fields: ["id", "description", "match_count"] })).data!.items,
	).toEqual([{ id: best.id, description: "Best seed", match_count: 3 }])
	const tail = (await call("media_list", { ...query, offset: 10 })).data!
	expect(tail).toMatchObject({ total: 14, next_offset: null })
	expect(new Set([...items, ...(tail.items as { id: string }[])].map((item) => item.id)).size).toBe(14)
	expect((await call("media_list", { ...query, fields: ["id"] })).data!.items).toEqual(
		items.map(({ id }) => ({ id })),
	)
	expect((await call("media_list", { ...query, keywords: ["missing"] })).data).toMatchObject({
		total: 0,
		items: [],
		next_offset: null,
	})
	expect((await call("media_list", query, "bob")).data!.items).toEqual([])
	expect((await call("media_list", { keywords: [] })).data!.items).toHaveLength(16)
	await expect(call("media_list", { keywords: "calm" })).rejects.toThrow("keywords")
	await expect(call("media_get", { id: best.id, fields: ["match_count"] })).rejects.toThrow()
})

it("discovers only tags co-occurring on owned assets and presets in the requested collection", async () => {
	const image = await save("seed.png")
	await call("media_update", { id: image.id, tags: ["identity-seed", "Calm", "CALM", "Κόσμος", "quoted' tag"] })
	const other = await save("unrelated.png")
	await call("media_update", { id: other.id, tags: ["private-other-tag"] })
	const dir = join(state.root, "alice", "breathing-presets")
	await mkdir(dir, { recursive: true })
	await writeFile(join(dir, "calm.wav"), "partial audio")
	await writeFile(join(dir, "calm.wav.label.json"), JSON.stringify({ tags: ["Identity-Seed", "sleeping", "calm"] }))
	expect((await call("get_available_assets_tags", { existing_tag: " IDENTITY-SEED " })).data).toEqual({
		tags: ["calm", "identity-seed", "quoted' tag", "sleeping", "κόσμοσ"],
	})
	expect((await call("get_available_assets_tags", { existing_tag: "identity" })).data).toEqual({ tags: [] })
	expect((await call("get_available_assets_tags", { existing_tag: "identity-seed" }, "bob")).data).toEqual({
		tags: [],
	})
	expect(
		(
			await call("media_list", {
				tags: ["identity-seed"],
				keywords: ["calm", "sleeping"],
				fields: ["id", "match_count"],
			})
		).data,
	).toMatchObject({
		total: 2,
		items: [
			{ id: "breathing:calm.wav", match_count: 2 },
			{ id: image.id, match_count: 1 },
		],
	})
	await expect(call("get_available_assets_tags", { existing_tag: "" })).rejects.toThrow()
	await expect(call("get_available_assets_tags", { existing_tag: [] })).rejects.toThrow()
})

it("normalizes Unicode keywords, binds literal labels, and includes ranking in explicit all-fields results", async () => {
	const asset = await save("unicode.png")
	await call("media_update", { id: asset.id, tags: ["Κόσμος", "quoted' tag"] })
	const result = await call("media_list", { keywords: ["ΚΟ\u0301ΣΜΟΣ", "quoted' tag"], fields: ["all"] })
	expect(result.data!.items).toMatchObject([
		{ id: asset.id, matched_keywords: ["κόσμοσ", "quoted' tag"], match_count: 2, prompt: null },
	])
})

it("merges ranked presets into deterministic pages rather than appending them after images", async () => {
	const asset = await save("seed.png")
	await call("media_update", { id: asset.id, tags: ["identity-seed", "calm"] })
	const dir = join(state.root, "alice", "breathing-presets")
	await mkdir(dir, { recursive: true })
	await writeFile(join(dir, "calm.wav"), "partial audio")
	await writeFile(join(dir, "calm.wav.label.json"), JSON.stringify({ tags: ["identity-seed", "calm", "sleeping"] }))
	const query = { tags: ["identity-seed"], keywords: ["calm", "sleeping"], fields: ["id", "match_count"], limit: 1 }
	expect((await call("media_list", query)).data).toEqual({
		total: 2,
		next_offset: 1,
		items: [{ id: "breathing:calm.wav", match_count: 2 }],
	})
	expect((await call("media_list", { ...query, offset: 1 })).data).toEqual({
		total: 2,
		next_offset: null,
		items: [{ id: asset.id, match_count: 1 }],
	})
})

it("retains case-insensitive MIME kind filtering from the SQLite library", async () => {
	const asset = await runWithUserContext("alice", () =>
		saveAssetBuffer(Buffer.from("image"), {
			filename: "legacy.png",
			mimeType: "IMAGE/PNG",
			source: "upload",
		}),
	)
	expect((await call("media_list", { kind: "image" })).data).toMatchObject({ total: 1, items: [{ id: asset.id }] })
	expect((await call("media_list", { kind: "other" })).data).toMatchObject({ total: 0, items: [] })
})

it("persists NSFW classification separately from tags, filters it, and validates patches atomically", async () => {
	const asset = await save("marked.png")
	await call("media_update", { id: asset.id, nsfw: true })
	await call("media_update", { id: asset.id, tags: ["portrait"] })
	expect((await call("media_get", { id: asset.id, fields: ["nsfw", "tags"] })).data).toEqual({
		nsfw: true,
		tags: ["portrait"],
	})
	expect((await call("media_list", { nsfw: true })).data).toMatchObject({ total: 1 })
	expect((await call("media_list", { nsfw: false })).data).toMatchObject({ total: 0 })
	await expect(call("media_update", { id: asset.id, nsfw: "false", description: "must not save" })).rejects.toThrow(
		"boolean",
	)
	runWithUserContext("alice", () => {
		expect(inheritedMediaNsfw(undefined, [asset.id])).toBe(true)
		expect(inheritedMediaNsfw(undefined, [getAssetPath(asset.id)!])).toBe(true)
		expect(inheritedMediaNsfw(false, [asset.id])).toBe(false)
		const catalog = new MediaCatalog(join(state.root, "alice/assets"))
		try {
			expect(catalog.get(asset.id)?.nsfw).toBe(true)
		} finally {
			catalog.close()
		}
	})
	expect((await call("media_update", { id: asset.id, nsfw: false }, "bob")).ok).toBe(false)
	await call("media_update", { id: asset.id, nsfw: false })
	expect((await call("media_list", { nsfw: false })).data).toMatchObject({ total: 1 })
})
it("lets the primary profile manage visible Clara expressions while excluding other profiles", async () => {
	const expression = await runWithUserContext("clara", () =>
		saveAssetBuffer(Buffer.from("png"), {
			filename: "expression.png",
			mimeType: "image/png",
			source: "tool",
			provenance: { tool: "generate_image" },
		}),
	)
	expect((await call("media_update", { id: expression.id, nsfw: true }, "ari")).data).toMatchObject({ nsfw: true })
	expect(
		(await call("media_update", { id: expression.id, nsfw: false, description: "A shared expression" }, "ari")).ok,
	).toBe(true)
	expect((await call("media_update", { id: expression.id, nsfw: false }, "bob")).ok).toBe(false)
	expect((await call("media_get", { id: expression.id, fields: ["nsfw", "description"] }, "clara")).data).toEqual({
		nsfw: false,
		description: "A shared expression",
	})
})

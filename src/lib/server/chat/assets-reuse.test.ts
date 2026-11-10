import { mkdtemp, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises"
import { createHash, randomUUID } from "node:crypto"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, expect, it, vi } from "vitest"

const state = vi.hoisted(() => ({
	root: "",
	prefix: "",
}))
vi.mock("../core/users", async (original) => {
	const actual = await original<typeof import("../core/users")>()
	return {
		...actual,
		runWithUserContext: <T>(user: string, fn: () => T) =>
			actual.runWithUserContext(user.startsWith(state.prefix) ? user : state.prefix + user, fn),
	}
})
import { mediaCatalog, visibleMediaRecords } from "./media-catalog"
import { runWithUserContext, userDataDir } from "../core/users"
import {
	getAsset,
	getAssetDataUrl,
	getAssetLocalPath,
	getAssetProvenance,
	reuseOrSaveImage,
	saveAssetBuffer,
} from "./assets"
import { callTestTool, settleTestTools } from "../tools/native-tool-test-support"
import type { ToolResult } from "../tools/types"

const png = Buffer.from(
	"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/l1sAAAAASUVORK5CYII=",
	"base64",
)
const options = {
	filename: "imported.png",
	mimeType: "image/png",
	source: "tool",
	provenance: { tool: "view_image", session_id: "new-chat" },
}
const asUser = <T>(fn: () => T, user = "user-1") => runWithUserContext(user, fn)
const userRoot = (user = "user-1") => asUser(() => userDataDir(), user)
const call = (name: string, args: Record<string, unknown>, user = "user-1") =>
	asUser(() => callTestTool(name, args), user) as Promise<ToolResult>
async function original(user = "user-1") {
	const asset = await asUser(
		() =>
			saveAssetBuffer(png, {
				filename: "original.png",
				mimeType: "image/png",
				source: "upload",
				provenance: { tool: "upload", parameters: { original: true } },
			}),
		user,
	)
	asUser(
		() =>
			mediaCatalog().update(asset.id, {
				description: "Existing description",
				people: ["Clara"],
				tags: ["identity-seed"],
			}),
		user,
	)
	return asUser(() => getAsset(asset.id)!, user)
}
function count(user = "user-1") {
	return asUser(() => visibleMediaRecords().length, user)
}
function inspected(result: ToolResult, bytes = png) {
	expect(result.ok).toBe(true)
	expect(result.attachments).toBeUndefined()
	expect(result.observations).toMatchObject([
		{
			role: "user",
			content: [
				{ type: "text" },
				{ type: "image_url", image_url: { url: "data:image/png;base64," + bytes.toString("base64") } },
			],
		},
	])
}

beforeEach(async () => {
	state.root = await mkdtemp(join(tmpdir(), "clara-image-reuse-"))
	state.prefix = "reuse-" + randomUUID().slice(0, 8) + "-"
})
afterEach(async () => {
	try {
		await settleTestTools()
	} finally {
		await Promise.all([
			rm(state.root, { recursive: true, force: true }),
			...["user-1", "user-2"].map((user) => rm(userRoot(user), { recursive: true, force: true })),
		])
	}
})

it("viewing a library path leaves its files and metadata unchanged", async () => {
	const asset = await original()
	const path = asUser(() => getAssetLocalPath(asset.id))
	const files = await readdir(join(userRoot(), "assets"))
	for (let repeat = 0; repeat < 3; repeat++) {
		const result = await call("view_image", { path })
		inspected(result)
	}
	expect(count()).toBe(1)
	expect(await readdir(join(userRoot(), "assets"))).toEqual(files)
	expect(asUser(() => getAsset(asset.id))).toEqual(asset)
	expect(asUser(() => getAssetProvenance(asset.id))).toEqual({ tool: "upload", parameters: { original: true } })
	expect(await asUser(() => getAssetDataUrl(asset.id))).toBe(`data:image/png;base64,${png.toString("base64")}`)
})

it("library paths and symlinks are inspected in place when hashes repeat", async () => {
	await original()
	const second = await asUser(() =>
		saveAssetBuffer(png, { filename: "second-event.png", mimeType: "image/png", source: "tool" }),
	)
	const path = asUser(() => getAssetLocalPath(second.id))
	const alias = join(state.root, "alias.png")
	await symlink(path, alias)
	inspected(await call("view_image", { path: alias }))
	inspected(await call("view_image", { path: join(userRoot(), "assets/../assets", path.split("/").pop()!) }))
	expect(count()).toBe(2)
})

it("external copies and data URLs reuse existing bytes while display names stay on attachments", async () => {
	const asset = await original()
	const external = join(state.root, "external.png")
	await writeFile(external, png)
	inspected(await call("view_image", { path: external }))
	for (const source of [{ path: external }, { data_url: `data:image/png;base64,${png.toString("base64")}` }]) {
		const result = await call("attach_image", {
			...source,
			filename: "message-label.png",
			alt: "A different caption",
		})
		expect(result.attachments).toEqual([
			{ assetId: asset.id, alt: "A different caption", filename: "message-label.png" },
		])
	}
	expect(count()).toBe(1)
	expect(asUser(() => getAsset(asset.id))).toEqual(asset)
})

it("a matching hash in another user's library never supplies their asset or metadata", async () => {
	const alice = await original()
	const bob = await asUser(() => reuseOrSaveImage(png, options), "user-2")
	expect(bob.id).not.toBe(alice.id)
	expect(bob.tags).toEqual([])
	expect(count("user-1")).toBe(1)
	expect(count("user-2")).toBe(1)
	expect(asUser(() => getAsset(alice.id), "user-2")).toBeNull()
})

it("a same-named external file is inspected without importing its different bytes", async () => {
	const asset = await original()
	const external = join(state.root, `${asset.id}.png`)
	const changed = Buffer.concat([png, Buffer.from("different")])
	await writeFile(external, changed)
	const result = await call("view_image", { path: external })
	inspected(result, changed)
	expect(count()).toBe(1)
	expect(await readFile(external)).toEqual(changed)
	expect(asUser(() => getAsset(asset.id))).toEqual(asset)
})

it("missing stored files are skipped and a valid matching asset is reused", async () => {
	const missing = await original()
	await rm(asUser(() => getAssetLocalPath(missing.id)))
	const valid = await asUser(() => saveAssetBuffer(png, options))
	expect((await asUser(() => reuseOrSaveImage(png, options))).id).toBe(valid.id)
	expect(count()).toBe(2)
})

it("a stale row alone does not prevent a fresh durable import", async () => {
	const missing = await original()
	await rm(asUser(() => getAssetLocalPath(missing.id)))
	const imported = await asUser(() => reuseOrSaveImage(png, options))
	expect(imported.id).not.toBe(missing.id)
	expect(await readFile(asUser(() => getAssetLocalPath(imported.id)))).toEqual(png)
})

it("concurrent first inspections create no image or metadata files", async () => {
	const external = join(state.root, "first.png")
	await writeFile(external, png)
	const results = await Promise.all(Array.from({ length: 8 }, () => call("view_image", { path: external })))
	for (const result of results) inspected(result)
	expect(count()).toBe(0)
	expect(
		await readdir(join(userRoot(), "assets")).catch((error: NodeJS.ErrnoException) => {
			if (error.code === "ENOENT") return []
			throw error
		}),
	).toEqual([])
})

it("concurrent imports remain scoped to their owner's library", async () => {
	const [alice, bob] = await Promise.all([
		asUser(() => reuseOrSaveImage(png, options)),
		asUser(() => reuseOrSaveImage(png, options), "user-2"),
	])
	expect(alice.id).not.toBe(bob.id)
	expect(count("user-1")).toBe(1)
	expect(count("user-2")).toBe(1)
})

it("a failed import releases its pending state so a later import can succeed", async () => {
	const circular: Record<string, unknown> = {}
	circular.self = circular
	await expect(
		asUser(() => reuseOrSaveImage(png, { ...options, provenance: { tool: "view_image", parameters: circular } })),
	).rejects.toThrow()
	expect(count()).toBe(0)
	expect(
		await readdir(join(userRoot(), "assets")).catch((error: NodeJS.ErrnoException) => {
			if (error.code === "ENOENT") return []
			throw error
		}),
	).toEqual([])
	const asset = await asUser(() => reuseOrSaveImage(png, options))
	expect(count()).toBe(1)
	expect(await readFile(asUser(() => getAssetLocalPath(asset.id)))).toEqual(png)
})

it("creators preserve separate generated IDs and explicit stable asset IDs", async () => {
	const upload = await original()
	const generated = await asUser(() =>
		saveAssetBuffer(png, {
			filename: "generated.png",
			mimeType: "image/png",
			source: "tool",
			provenance: { tool: "generate_image", backend_job_id: "backend-2" },
		}),
	)
	const explicit = await asUser(() =>
		saveAssetBuffer(png, {
			id: "stable-upload-id",
			filename: "selected.png",
			mimeType: "image/png",
			source: "upload",
		}),
	)
	expect(new Set([upload.id, generated.id, explicit.id]).size).toBe(3)
	expect(explicit.id).toBe("stable-upload-id")
	expect(asUser(() => getAssetProvenance(generated.id))?.backend_job_id).toBe("backend-2")
	expect(count()).toBe(3)
})

it.each(["added", "edited"])("reuses an image after its metadata was externally %s", async (change) => {
	const frozen = Date.now()
	vi.spyOn(Date, "now").mockReturnValue(frozen)
	try {
		const seed =
			change === "added"
				? await asUser(() =>
						saveAssetBuffer(Buffer.from("seed"), {
							filename: "seed.txt",
							mimeType: "text/plain",
							source: "upload",
						}),
					)
				: await original()
		const catalog = asUser(() => mediaCatalog())
		asUser(() => visibleMediaRecords())
		const id = change === "added" ? "external-image" : seed.id
		const storageKey = change === "added" ? "external-image.png" : catalog.get(id)!.storageKey
		const directory = catalog.directory
		const previous = catalog.get(seed.id)!
		await writeFile(join(directory, storageKey), png)
		await writeFile(
			join(directory, `${id}.meta.json`),
			JSON.stringify({
				...previous,
				id,
				storageKey,
				mimeType: "image/png",
				filename: "External name.png",
				description: "External description",
				tags: ["external-tag"],
				sizeBytes: png.length,
				sha256: createHash("sha256").update(png).digest("hex"),
			}),
		)
		// Allow the same filesystem notification that drove the predecessor's refresh.
		await new Promise((resolve) => setTimeout(resolve, 60))
		const before = await readdir(directory)
		const reused = await asUser(() => reuseOrSaveImage(png, options, join(directory, storageKey)))
		expect(reused).toMatchObject({
			id,
			filename: "External name.png",
			description: "External description",
			tags: ["external-tag"],
		})
		expect(await readdir(directory)).toEqual(before)
	} finally {
		vi.restoreAllMocks()
	}
})

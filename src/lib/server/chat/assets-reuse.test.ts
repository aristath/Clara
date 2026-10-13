import { mkdtemp, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, expect, it, vi } from "vitest"

const state = vi.hoisted(() => ({
	root: "",
	handles: new Map<string, ReturnType<typeof import("../core/user-db").createUserStateDb>>(),
}))
vi.mock("../core/users", async (original) => {
	const actual = await original<typeof import("../core/users")>()
	return { ...actual, userDataDir: () => join(state.root, actual.currentUserId()) }
})
vi.mock("../core/user-db", async (original) => {
	const actual = await original<typeof import("../core/user-db")>()
	const { currentUserId } = await import("../core/users")
	const handle = () => state.handles.get(currentUserId())!
	return {
		...actual,
		getUserStateHandle: handle,
		stmts: new Proxy({}, { get: (_target, key): unknown => Reflect.get(handle().stmts, key) as unknown }),
	}
})
vi.mock("../integrations/imagegen", () => ({ generateQwenImage: vi.fn() }))
import { createUserStateDb } from "../core/user-db"
import { runWithUserContext } from "../core/users"
import {
	getAsset,
	getAssetDataUrl,
	getAssetLocalPath,
	getAssetProvenance,
	reuseOrSaveImage,
	saveAssetBuffer,
	savePipeUploadedAsset,
} from "./assets"
import { imageTools } from "../tools/images"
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
const asUser = <T>(fn: () => T, user = "alice") => runWithUserContext(user, fn)
const call = (name: string, args: Record<string, unknown>, user = "alice") =>
	asUser(() => imageTools.find((tool) => tool.name === name)!.execute(args), user) as Promise<ToolResult>
async function original(user = "alice") {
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
	state.handles
		.get(user)!
		.db.prepare("UPDATE assets SET description=?, people=?, tags=? WHERE id=?")
		.run("Existing description", '["Clara"]', '["identity-seed"]', asset.id)
	return asUser(() => getAsset(asset.id)!, user)
}
function count(user = "alice") {
	return (state.handles.get(user)!.db.prepare("SELECT count(*) AS n FROM assets").get() as { n: number }).n
}
beforeEach(async () => {
	state.root = await mkdtemp(join(tmpdir(), "clara-image-reuse-"))
	for (const user of ["alice", "bob"]) state.handles.set(user, createUserStateDb(":memory:"))
})
afterEach(async () => {
	for (const handle of state.handles.values()) handle.db.close()
	state.handles.clear()
	await rm(state.root, { recursive: true, force: true })
})

it("viewing a library path repeatedly reuses its ID, bytes and all metadata", async () => {
	const asset = await original()
	const path = asUser(() => getAssetLocalPath(asset.id))
	const files = await readdir(join(state.root, "alice/assets"))
	for (let repeat = 0; repeat < 3; repeat++) {
		const result = await call("view_image", { path })
		expect(result.attachments).toEqual([{ assetId: asset.id, alt: asset.filename }])
	}
	expect(count()).toBe(1)
	expect(await readdir(join(state.root, "alice/assets"))).toEqual(files)
	expect(asUser(() => getAsset(asset.id))).toEqual(asset)
	expect(asUser(() => getAssetProvenance(asset.id))).toEqual({ tool: "upload", parameters: { original: true } })
	expect(await asUser(() => getAssetDataUrl(asset.id))).toBe(`data:image/png;base64,${png.toString("base64")}`)
})

it("known library paths and symlinks keep the selected asset identity when hashes repeat", async () => {
	await original()
	const second = await asUser(() =>
		saveAssetBuffer(png, { filename: "second-event.png", mimeType: "image/png", source: "tool" }),
	)
	const path = asUser(() => getAssetLocalPath(second.id))
	const alias = join(state.root, "alias.png")
	await symlink(path, alias)
	expect((await call("view_image", { path: alias })).attachments?.[0].assetId).toBe(second.id)
	expect(
		(await call("view_image", { path: join(state.root, "alice/assets/../assets", path.split("/").pop()!) }))
			.attachments?.[0].assetId,
	).toBe(second.id)
	expect(count()).toBe(2)
})

it("external copies and data URLs reuse existing bytes while display names stay on attachments", async () => {
	const asset = await original()
	const external = join(state.root, "external.png")
	await writeFile(external, png)
	expect((await call("view_image", { path: external })).attachments?.[0].assetId).toBe(asset.id)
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
	const bob = await asUser(() => reuseOrSaveImage(png, options), "bob")
	expect(bob.id).not.toBe(alice.id)
	expect(bob.tags).toEqual([])
	expect(count("alice")).toBe(1)
	expect(count("bob")).toBe(1)
	expect(asUser(() => getAsset(alice.id), "bob")).toBeNull()
})

it("a same-named external file with different bytes is imported as a new image", async () => {
	const asset = await original()
	const external = join(state.root, `${asset.id}.png`)
	const changed = Buffer.concat([png, Buffer.from("different")])
	await writeFile(external, changed)
	const result = await call("view_image", { path: external })
	expect(result.attachments?.[0].assetId).not.toBe(asset.id)
	expect(count()).toBe(2)
	expect(await readFile(asUser(() => getAssetLocalPath(result.attachments![0].assetId)))).toEqual(changed)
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

it("concurrent first inspections of an external image import once per user", async () => {
	const external = join(state.root, "first.png")
	await writeFile(external, png)
	const results = await Promise.all(Array.from({ length: 8 }, () => call("view_image", { path: external })))
	expect(new Set(results.map((result) => result.attachments?.[0].assetId)).size).toBe(1)
	expect(count()).toBe(1)
	expect(await readdir(join(state.root, "alice/assets"))).toHaveLength(1)
})

it("concurrent imports remain scoped to their owner's database", async () => {
	const [alice, bob] = await Promise.all([
		asUser(() => reuseOrSaveImage(png, options)),
		asUser(() => reuseOrSaveImage(png, options), "bob"),
	])
	expect(alice.id).not.toBe(bob.id)
	expect(count("alice")).toBe(1)
	expect(count("bob")).toBe(1)
})

it("a failed import releases its pending state so a later import can succeed", async () => {
	const circular: Record<string, unknown> = {}
	circular.self = circular
	await expect(
		asUser(() => reuseOrSaveImage(png, { ...options, provenance: { tool: "view_image", parameters: circular } })),
	).rejects.toThrow()
	expect(count()).toBe(0)
	expect(await readdir(join(state.root, "alice/assets"))).toEqual([])
	const asset = await asUser(() => reuseOrSaveImage(png, options))
	expect(count()).toBe(1)
	expect(await readFile(asUser(() => getAssetLocalPath(asset.id)))).toEqual(png)
})

it("creators still preserve separate event IDs and caller-supplied phone upload IDs", async () => {
	const upload = await original()
	const generated = await asUser(() =>
		saveAssetBuffer(png, {
			filename: "generated.png",
			mimeType: "image/png",
			source: "tool",
			provenance: { tool: "generate_image", backend_job_id: "backend-2" },
		}),
	)
	const phone = await asUser(() =>
		savePipeUploadedAsset(png, { uploadId: "phone-transfer-id", filename: "phone.png", mimeType: "image/png" }),
	)
	expect(new Set([upload.id, generated.id, phone.id]).size).toBe(3)
	expect(phone.id).toBe("phone-transfer-id")
	expect(asUser(() => getAssetProvenance(generated.id))?.backend_job_id).toBe("backend-2")
	expect(count()).toBe(3)
})

import { afterEach, expect, it, vi } from "vitest"
import {
	copyFileSync,
	readdirSync,
	mkdtempSync,
	mkdirSync,
	readFileSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs"
import { join, resolve } from "node:path"
import { tmpdir } from "node:os"
const fixture = vi.hoisted(() => ({ root: "" }))
vi.mock("../core/app-root.ts", () => ({ appRoot: () => fixture.root || process.cwd() }))
import { saveAssetBuffer, saveProducedAssetBuffer, getAsset } from "./assets"
import { MediaPublishedError } from "./media-records"
import * as engine from "./media-engine"
import { mediaCatalog, visibleMediaRecords } from "./media-catalog"
import { userDataDir, runWithUserContext } from "../core/users"

afterEach(() => {
	vi.restoreAllMocks()
	rmSync(userDataDir("publication"), { recursive: true, force: true })
	if (fixture.root) rmSync(fixture.root, { recursive: true, force: true })
})

it("returns durable media while the catalogue transport is unavailable, then refreshes when it returns", async () => {
	fixture.root = mkdtempSync(join(tmpdir(), "clara-media-publication-"))
	mkdirSync(join(fixture.root, ".bin"))
	symlinkSync(resolve(".bin/media"), join(fixture.root, ".bin/media"))
	const content = Buffer.from("saved once")
	const asset = await runWithUserContext("publication", () =>
		saveAssetBuffer(content, {
			id: "published",
			filename: "saved.txt",
			mimeType: "text/plain",
		}),
	)
	expect(asset.id).toBe("published")
	const directory = join(userDataDir("publication"), "assets")
	const record = JSON.parse(readFileSync(join(directory, "published.meta.json"), "utf8")) as {
		id: string
		storageKey: string
	}
	expect(record.id).toBe(asset.id)
	expect(readFileSync(join(directory, record.storageKey))).toEqual(content)
	// Restore the catalogue transport. The next real lookup performs the refresh.
	mkdirSync(join(fixture.root, "scripts"))
	copyFileSync(resolve("scripts/go-engine-worker.mjs"), join(fixture.root, "scripts/go-engine-worker.mjs"))
	runWithUserContext("publication", () => {
		expect(visibleMediaRecords().map(({ record }) => record.id)).toEqual([asset.id])
		expect(getAsset(asset.id)).toEqual(asset)
		mediaCatalog().close()
	})
})

it("retains a published-but-unconfirmed error when catalogue communication is unavailable", async () => {
	const cause = Object.assign(new Error("Final directory flush failed"), { published: true })
	vi.spyOn(engine, "mediaUpload").mockRejectedValueOnce(cause)
	vi.spyOn(engine, "mediaQuery").mockImplementation(() => {
		throw new Error("Catalogue unavailable")
	})
	await expect(
		runWithUserContext("publication", () =>
			saveAssetBuffer(Buffer.from("saved"), {
				filename: "saved.txt",
				mimeType: "text/plain",
			}),
		),
	).rejects.toMatchObject({ constructor: MediaPublishedError, cause })
})

it("preserves the filesystem cause of a publication error through the Go transport", async () => {
	fixture.root = mkdtempSync(join(tmpdir(), "clara-media-publication-"))
	mkdirSync(join(fixture.root, ".bin"))
	writeFileSync(
		join(fixture.root, ".bin/media"),
		`#!${process.execPath}
process.stdin.once("data", () => {
 process.stdout.write(JSON.stringify({error:"sync assets: input/output error",errno:-5,published:true}) + "\\n", () => process.exit(0))
})
`,
		{ mode: 0o700 },
	)
	await expect(
		runWithUserContext("publication", () =>
			saveAssetBuffer(Buffer.from("saved"), { filename: "saved.txt", mimeType: "text/plain" }),
		),
	).rejects.toMatchObject({
		constructor: MediaPublishedError,
		cause: { message: "sync assets: input/output error", code: "EIO", errno: -5, published: true },
	})
})

it.each([false, true])(
	"recovers produced bytes through a publication outage without duplicate assets (published=%s)",
	async (published) => {
		fixture.root = mkdtempSync(join(tmpdir(), "clara-produced-publication-"))
		mkdirSync(join(fixture.root, ".bin"))
		mkdirSync(join(fixture.root, "scripts"))
		symlinkSync(resolve(".bin/media"), join(fixture.root, ".bin/media"))
		copyFileSync(resolve("scripts/go-engine-worker.mjs"), join(fixture.root, "scripts/go-engine-worker.mjs"))
		const upload = engine.mediaUpload
		const spy = vi.spyOn(engine, "mediaUpload").mockImplementationOnce(async (...args) => {
			if (published) await upload(...args)
			throw Object.assign(new Error("Temporary publication outage"), { errno: -5, published })
		})
		const asset = await runWithUserContext("publication", () =>
			saveProducedAssetBuffer(Buffer.from("retained output"), {
				id: "produced",
				filename: "produced.txt",
				mimeType: "text/plain",
				source: "tool",
			}),
		)
		expect(asset.id).toBe("produced")
		expect(spy).toHaveBeenCalledTimes(2)
		for (const [request] of spy.mock.calls)
			expect(request).toMatchObject({ options: { id: "produced", recover: true } })
		expect(readdirSync(join(userDataDir("publication"), "assets")).filter((name) => name.endsWith(".txt"))).toEqual(
			["produced.txt"],
		)
		expect(runWithUserContext("publication", () => visibleMediaRecords().map(({ record }) => record.id))).toEqual([
			"produced",
		])
		runWithUserContext("publication", () => mediaCatalog().close())
	},
)

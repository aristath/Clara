import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { readdirSync, readFileSync, rmSync } from "node:fs"
import { join } from "node:path"
let user = "",
	sequence = 0
beforeEach(() => {
	user = `publication-${++sequence}`
})
import { saveAssetBuffer, saveProducedAssetBuffer, getAsset } from "./assets"
import { MediaPublishedError } from "./media-records"
import * as engine from "./media-engine"
import { mediaCatalog, visibleMediaRecords } from "./media-catalog"
import { userDataDir, runWithUserContext } from "../core/users"
import { domainObservations } from "../core/domain-client"

afterEach(() => {
	vi.restoreAllMocks()
	rmSync(userDataDir(user), { recursive: true, force: true })
})

it("returns durable media while the catalogue transport is unavailable, then refreshes when it returns", async () => {
	const disconnected = vi.spyOn(engine, "mediaQuery").mockImplementation(() => {
		throw new Error("Catalogue query client unavailable")
	})
	const content = Buffer.from("saved once")
	const asset = await runWithUserContext(user, () =>
		saveAssetBuffer(content, {
			id: "published",
			filename: "saved.txt",
			mimeType: "text/plain",
		}),
	)
	expect(asset.id).toBe("published")
	const directory = join(userDataDir(user), "assets")
	const record = JSON.parse(readFileSync(join(directory, "published.meta.json"), "utf8")) as {
		id: string
		storageKey: string
	}
	expect(record.id).toBe(asset.id)
	expect(readFileSync(join(directory, record.storageKey))).toEqual(content)
	// Publication returns its native projection without another query.
	disconnected.mockRestore()
	runWithUserContext(user, () => {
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
		runWithUserContext(user, () =>
			saveAssetBuffer(Buffer.from("saved"), {
				filename: "saved.txt",
				mimeType: "text/plain",
			}),
		),
	).rejects.toMatchObject({ constructor: MediaPublishedError, cause })
})

it("preserves native publication errno without overwriting accepted bytes", async () => {
	await runWithUserContext(user, () =>
		saveAssetBuffer(Buffer.from("original"), { id: "exclusive", filename: "saved.txt", mimeType: "text/plain" }),
	)
	await expect(
		runWithUserContext(user, () =>
			saveAssetBuffer(Buffer.from("replacement"), {
				id: "exclusive",
				filename: "saved.txt",
				mimeType: "text/plain",
			}),
		),
	).rejects.toMatchObject({ code: "EEXIST", errno: -17 })
	expect(readFileSync(join(userDataDir(user), "assets", "exclusive.txt"), "utf8")).toBe("original")
})

it.each([false, true])(
	"recovers produced bytes through a publication outage without duplicate assets (published=%s)",
	async (published) => {
		const upload = engine.mediaUpload
		const spy = vi.spyOn(engine, "mediaUpload").mockImplementationOnce(async (...args) => {
			expect(domainObservations().active).toContainEqual(
				expect.objectContaining({ domain: "media", op: "publish-produced", id: "produced" }),
			)
			if (published) await upload(...args)
			throw Object.assign(new Error("Temporary publication outage"), { errno: -5, published })
		})
		const asset = await runWithUserContext(user, () =>
			saveProducedAssetBuffer(Buffer.from("retained output"), {
				id: "produced",
				filename: "produced.txt",
				mimeType: "text/plain",
				source: "tool",
			}),
		)
		expect(asset.id).toBe("produced")
		expect(domainObservations().active).not.toContainEqual(
			expect.objectContaining({ domain: "media", op: "publish-produced", id: "produced" }),
		)
		expect(spy).toHaveBeenCalledTimes(2)
		for (const [request] of spy.mock.calls)
			expect(request).toMatchObject({ options: { id: "produced", recover: true } })
		expect(readdirSync(join(userDataDir(user), "assets")).filter((name) => name.endsWith(".txt"))).toEqual([
			"produced.txt",
		])
		expect(runWithUserContext(user, () => visibleMediaRecords().map(({ record }) => record.id))).toEqual([
			"produced",
		])
		runWithUserContext(user, () => mediaCatalog().close())
	},
)

import { expect, it, vi } from "vitest"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { writeAtomicFile } from "../files/atomic"
const state = vi.hoisted(() => ({ presets: [] as unknown[] }))
vi.mock("../integrations/breathing-presets", () => ({ listBreathingMediaFiles: () => Promise.resolve(state.presets) }))
import { mediaCatalog } from "./media-catalog"
import { runWithUserContext, userDataDir } from "../core/users"
import { listMedia, getAvailableAssetTags } from "./media-library"
import type { MediaRecord } from "./media-records"

it("retains library contents, ordering, sharing and Unicode matching with manageable shared media", async () => {
	const fixture = JSON.parse(readFileSync("packages/media/testdata/predecessor.json", "utf8")) as {
		records: { owner: string; record: MediaRecord }[]
		presets: unknown[]
		queries: { owner: string; options: Parameters<typeof listMedia>[0]; result: unknown }[]
		tagQueries: { owner: string; tag: string; result: string[] }[]
	}
	state.presets = fixture.presets
	for (const { owner, record } of fixture.records)
		writeAtomicFile(join(userDataDir(owner), "assets", record.id + ".meta.json"), JSON.stringify(record), true)
	for (const query of fixture.queries)
		expect(await runWithUserContext(query.owner, () => listMedia(query.options)), JSON.stringify(query)).toEqual(
			query.result,
		)
	for (const query of fixture.tagQueries)
		expect(await runWithUserContext(query.owner, () => getAvailableAssetTags(query.tag))).toEqual(query.result)
	for (const owner of ["user-1", "clara", "other"]) runWithUserContext(owner, () => mediaCatalog().close())
})

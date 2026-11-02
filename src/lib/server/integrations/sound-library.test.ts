import { copyFileSync, mkdirSync, mkdtempSync, rmSync, symlinkSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { afterAll, beforeAll, expect, it, vi } from "vitest"

const fixture = vi.hoisted(() => ({ root: "" }))
vi.mock("../core/app-root", () => ({ appRoot: () => fixture.root }))
let library: typeof import("./sound-library")
let users: typeof import("../core/users")

beforeAll(async () => {
	fixture.root = mkdtempSync(join(tmpdir(), "clara-sound-library-"))
	const folder = join(fixture.root, "data/female-sounds/laugh")
	mkdirSync(folder, { recursive: true })
	symlinkSync(resolve(".bin"), join(fixture.root, ".bin"))
	symlinkSync(resolve("scripts"), join(fixture.root, "scripts"))
	copyFileSync(resolve("data/runtime.json"), join(fixture.root, "data/runtime.json"))
	copyFileSync(resolve("data/female-sounds/expressions/v1-laugh-short-01.opus"), join(folder, "v1-laugh.opus"))
	library = await import("./sound-library")
	users = await import("../core/users")
})
afterAll(() => rmSync(fixture.root, { recursive: true, force: true }))

it("inventories intact recordings as unavailable and persists user-owned labels with optimistic revisions", async () => {
	const initial = await library.loadSoundCatalog()
	expect(initial).toMatchObject({
		revision: "missing",
		recordings: [{ id: "laugh/v1-laugh.opus", name: "v1-laugh", enabled: false, performer: "v1" }],
		presets: [],
	})
	initial.recordings[0] = { ...initial.recordings[0], name: "chuckle", enabled: true, description: "A brief laugh" }
	initial.presets.push({
		name: "two-laughs",
		description: "Two small laughs",
		sequence: "chuckle pause-500ms chuckle",
		enabled: true,
	})
	const saved = await library.saveSoundCatalog(initial)
	expect(saved.revision).not.toBe("missing")
	expect(await library.loadSoundCatalog()).toEqual(saved)
	await expect(library.saveSoundCatalog(initial)).rejects.toMatchObject({ status: 409 })
	const other = await users.runWithUserContext("other", () => library.loadSoundCatalog())
	expect(other.revision).toBe("missing")
	expect(other.recordings[0].enabled).toBe(false)
	expect(other.presets).toEqual([])
})

it("previews unsaved labels without changing durable state", async () => {
	const original = await library.loadSoundCatalog()
	const draft = structuredClone(original)
	draft.recordings[0].description = "Unsaved preview"
	const preview = await library.previewSoundCatalog(draft, "chuckle")
	expect(preview.recordings[0].description).toBe("Unsaved preview")
	expect(await library.loadSoundCatalog()).toEqual(original)
})

it("previews an unsaved composite independently of unfinished presets and availability flags", async () => {
	const original = await library.loadSoundCatalog()
	const draft = structuredClone(original)
	draft.recordings[0].enabled = false
	draft.presets.push(
		{
			name: "composite",
			description: "",
			enabled: false,
			sequence: "two-laughs pause-250ms oneOf(chuckle,two-laughs)",
		},
		{ name: "unfinished", description: "", enabled: false, sequence: "" },
		{ name: "broken", description: "", enabled: false, sequence: "missing" },
	)
	expect(await library.previewSoundCatalog(draft, "composite")).toMatchObject({ presets: draft.presets })
	await expect(library.previewSoundCatalog(draft, "oneOf(chuckle,broken)")).rejects.toThrow("missing")
	await expect(library.previewSoundCatalog(draft, "unfinished")).rejects.toThrow("Enter at least one sound")
	await expect(library.saveSoundCatalog(draft)).rejects.toThrow()
	expect(await library.loadSoundCatalog()).toEqual(original)
})

it("rejects invalid edits and dependencies without publishing partial changes", async () => {
	const original = await library.loadSoundCatalog()
	for (const patch of [
		{ recordings: [] },
		{ recordings: [{ ...original.recordings[0], id: "../secret.opus" }] },
		{ presets: [{ name: "chuckle", description: "", sequence: "chuckle", enabled: true }] },
		{ presets: [{ name: "missing-sound", description: "", sequence: "missing", enabled: true }] },
		{ presets: [{ name: "cycle", description: "", sequence: "cycle", enabled: true }] },
		{ presets: [{ name: "choice", description: "", sequence: "oneOf(chuckle,missing)", enabled: true }] },
		{ presets: [{ name: "choice", description: "", sequence: "oneOf(chuckle,choice)", enabled: true }] },
	]) {
		await expect(library.saveSoundCatalog({ ...original, ...patch })).rejects.toThrow()
		expect(await library.loadSoundCatalog()).toEqual(original)
	}
})

it("saves and updates an available preset with private dependencies without exposing them", async () => {
	await users.runWithUserContext("private-components", async () => {
		const draft = await library.loadSoundCatalog()
		draft.presets.push(
			{ name: "private-laugh", description: "", sequence: "v1-laugh", enabled: false },
			{ name: "laughter", description: "", sequence: "oneOf(v1-laugh,private-laugh)", enabled: true },
		)
		const saved = await library.saveSoundCatalog(draft)
		expect(saved.recordings[0].enabled).toBe(false)
		saved.presets[1].sequence += " pause-1s"
		const updated = await library.saveSoundCatalog(saved)
		expect((await library.loadSoundCatalog()).presets[1].sequence).toBe(updated.presets[1].sequence)
		expect(await library.availableSounds()).toMatchObject({ sounds: [], presets: [{ name: "laughter" }] })
	})
})

it("exposes only enabled vocabulary and rejects path traversal and symlinks", async () => {
	expect(await library.availableSounds()).toMatchObject({
		sounds: [{ name: "chuckle", takes: 1 }],
		presets: [{ name: "two-laughs" }],
	})
	expect(await library.soundRecordingPath("laugh/v1-laugh.opus")).toContain("female-sounds/laugh/v1-laugh.opus")
	await expect(library.soundRecordingPath("../secret.opus")).rejects.toMatchObject({ status: 404 })
	symlinkSync(
		join(fixture.root, "data/female-sounds/laugh/v1-laugh.opus"),
		join(fixture.root, "data/female-sounds/alias.opus"),
	)
	await expect(library.soundRecordingPath("alias.opus")).rejects.toMatchObject({ status: 404 })
})

it("projects only enabled preset metadata into context without components or filenames", async () => {
	await users.runWithUserContext("context-presets", async () => {
		expect(library.soundCatalogContext()).toBe("")
		const draft = await library.loadSoundCatalog()
		draft.presets.push(
			{ name: "gentle-laugh", description: "Brief amusement", sequence: "v1-laugh", enabled: true },
			{ name: "private-laugh", description: "Private component", sequence: "v1-laugh", enabled: false },
			{
				name: "breathing",
				description: "Unhurried rhythm",
				sequence: "private-laugh pause-1s",
				enabled: true,
				loop: true,
			},
		)
		await library.saveSoundCatalog(draft)
		expect(JSON.parse(library.soundCatalogContext())).toEqual([
			{ name: "gentle-laugh", description: "Brief amusement", loop: false },
			{ name: "breathing", description: "Unhurried rhythm", loop: true },
		])
	})
	users.runWithUserContext("no-context-presets", () => expect(library.soundCatalogContext()).toBe(""))
})

import { execFileSync } from "node:child_process"
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { afterEach, beforeEach, expect, it } from "vitest"

let root: string
let cwd: string
const appRoot = resolve(".")

beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "clara-reference-plan-"))
	cwd = join(root, "run")
	mkdirSync(cwd)
	mkdirSync(join(root, "users/test"), { recursive: true })
})
afterEach(() => rmSync(root, { recursive: true, force: true }))

function metadata(entities: Record<string, unknown>[]) {
	writeFileSync(join(root, "users/test/reference-entities.json"), JSON.stringify({ version: 1, entities }))
}
function prepare(entities: string[], count?: string | number) {
	return JSON.parse(
		execFileSync(process.execPath, [join(appRoot, "data/playbooks/generation-references/files.mjs")], {
			cwd,
			env: {
				...process.env,
				OPERATION: "prepare",
				CLARA_APP_ROOT: appRoot,
				CLARA_DATA_DIR: root,
				CLARA_USER_ID: "test",
				prompt: "  Original scene\nunchanged  ",
				entities: JSON.stringify(entities),
				...(count === undefined ? {} : { count: String(count) }),
			},
			encoding: "utf8",
			stdio: ["ignore", "pipe", "pipe"],
		}),
	) as {
		entities: { id: string; name: string; kind: string; minimumReferences: number; preferredReferences: number }[]
		instructions: string
		prompt: string
	}
}

it("defaults to two identity references per requested subject", () => {
	const request = prepare(["Clara", "Daphne"])
	expect(
		request.entities.map(({ minimumReferences, preferredReferences }) => [minimumReferences, preferredReferences]),
	).toEqual([
		[2, 2],
		[2, 2],
	])
})

it.each([1, 3, 4])("uses explicit count %s for every subject instead of registry counts", (count) => {
	const request = prepare(["Clara", "Daphne"], count)
	expect(
		request.entities.map(({ minimumReferences, preferredReferences }) => [minimumReferences, preferredReferences]),
	).toEqual([
		[count, count],
		[count, count],
	])
})

it.each([0, 10, 1.5, "not-a-number"])("rejects invalid count %s before selecting references", (count) => {
	expect(() => prepare(["Clara"], count)).toThrow("Reference count must be an integer from 1 to 9")
})

it("adds a dog from caller metadata and resolves Unicode aliases in first occurrence order", () => {
	metadata([{ id: "dog", name: "Test dog", person: "Catalog dog", aliases: ["ΟΣ", "Pup"], kind: "dog" }])
	const request = prepare([" ος ", "ＤＡＰＨＮＥ", "Pup", "DAFNI", "Ari", "Αριστείδης"])
	expect(request.entities.map(({ id, kind }) => ({ id, kind }))).toEqual([
		{ id: "dog", kind: "dog" },
		{ id: "daphne", kind: "human" },
		{ id: "aristeidis", kind: "human" },
	])
	expect(request.prompt).toBe("  Original scene\nunchanged  ")
	expect(request.instructions).not.toContain("auburn")
})

it.each([
	{
		entity: { id: "new", name: "New", person: "New", aliases: ["Ari"], kind: "dog" },
		message: "Ambiguous reference entity alias",
	},
	{ entity: { id: "clara", minimumReferences: 0 }, message: "Invalid reference metadata" },
	{ entity: { id: "new", name: "New", person: "New", kind: "unknown" }, message: "Invalid reference metadata" },
	{
		entity: { id: "new", name: "New", person: "New", kind: "dog", minimumReferences: 3, preferredReferences: 2 },
		message: "Invalid reference metadata",
	},
	{
		entity: { id: "new", name: "New", person: "New", kind: "dog", preferredReferences: 11 },
		message: "Invalid reference metadata",
	},
])("rejects registry metadata that would change identity or allocation semantics: $message", ({ entity, message }) => {
	metadata([entity])
	expect(() => prepare(["Clara"])).toThrow(message)
})

it("freezes registry and style in the prepared request rather than looking them up again during composition", () => {
	const isolatedApp = join(root, "app")
	mkdirSync(join(isolatedApp, "data/image-styles"), { recursive: true })
	cpSync(join(appRoot, "data/reference-entities.json"), join(isolatedApp, "data/reference-entities.json"))
	cpSync(join(appRoot, "data/image-styles/clara-anime.json"), join(isolatedApp, "data/image-styles/clara-anime.json"))
	const request = prepare(["Daphne"])
	metadata([{ id: "daphne", name: "Changed", person: "Changed", kind: "dog" }])
	writeFileSync(join(isolatedApp, "data/image-styles/clara-anime.json"), "broken")
	const subject = { ...request.entities[0], count: 1, images: [{ id: "owned-image" }] }
	const result = JSON.parse(
		execFileSync(process.execPath, [join(appRoot, "data/playbooks/generation-references/files.mjs")], {
			cwd,
			env: {
				...process.env,
				OPERATION: "compose",
				CLARA_APP_ROOT: isolatedApp,
				CLARA_DATA_DIR: root,
				CLARA_USER_ID: "test",
				REQUEST: JSON.stringify(request),
				SUBJECT_REFERENCES: JSON.stringify([subject]),
				SETTING_REFERENCES: "[]",
			},
			encoding: "utf8",
		}),
	) as { prompt: string; reference_ids: string[] }
	expect(result.prompt).toContain("Human anatomy for Daphne")
	expect(result.prompt).not.toContain("Changed")
	expect(result.prompt).toContain(request.instructions)
	expect(result.reference_ids).toEqual(["owned-image"])
	expect(result.prompt).toContain("<Picture 1>")
	expect(result.prompt).toContain("Action and setting: " + request.prompt)
	expect(JSON.parse(readFileSync(join(cwd, "result.json"), "utf8"))).toEqual(result)
})

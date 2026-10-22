import { execFileSync } from "node:child_process"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { afterEach, beforeEach, expect, it } from "vitest"

const helper = resolve("data/playbooks/identity-seeds/files.mjs")
let cwd: string
const images = [
	{ id: "image-a", description: "Frontal portrait" },
	{ id: "image-b", description: "Seated profile" },
	{ id: "image-c", description: "Standing outdoors" },
]
beforeEach(() => {
	cwd = mkdtempSync(join(tmpdir(), "clara-subconcious-selection-"))
	writeFileSync(join(cwd, "available-images.json"), JSON.stringify(images))
})
afterEach(() => rmSync(cwd, { recursive: true, force: true }))

function run(operation: string, purpose = "character"): unknown {
	return JSON.parse(
		execFileSync(process.execPath, [helper], {
			cwd,
			env: {
				...process.env,
				OPERATION: operation,
				PURPOSE: purpose,
				PERSON: "Clara",
				COUNT: "2",
				prompt: "Original scene\nwith a second line",
			},
			encoding: "utf8",
			stdio: ["ignore", "pipe", "pipe"],
		}),
	)
}

it.each([
	"REF3, REF1",
	"I would choose ref 3 first, then REF-1.",
	'["REF3", "REF1"]',
	'```json\n["REF3", "REF1"]\n```',
])("resolves ordinary subconscious model text without requiring JSON: %s", (answer) => {
	writeFileSync(join(cwd, "selection-response.txt"), answer)
	expect(run("read-selection")).toEqual(["image-c", "image-a"])
})

it.each(["NONE", "None. The scene is at a cafe."])("accepts non-home decision: %s", (answer) => {
	writeFileSync(join(cwd, "selection-response.txt"), answer)
	expect(run("read-selection", "home-setting")).toEqual([])
})

it("resolves the chosen home label", () => {
	writeFileSync(join(cwd, "selection-response.txt"), "REF2")
	expect(run("read-selection", "home-setting")).toEqual(["image-b"])
})

it.each(["REF1, REF1", "REF1, REF999", "REF1", "REF1, REF2, REF3", "I cannot decide"])(
	"retains candidate and count validation: %s",
	(answer) => {
		writeFileSync(join(cwd, "selection-response.txt"), answer)
		expect(() => run("read-selection")).toThrow()
	},
)

it("does not guess between conflicting home decisions", () => {
	writeFileSync(join(cwd, "selection-response.txt"), "NONE or REF1")
	expect(() => run("read-selection", "home-setting")).toThrow("Conflicting environment reference selection")
})

it("passes all descriptions and the original scene without tool instructions", () => {
	const prepared = run("prepare") as { candidates: typeof images; prompt: string }
	expect(prepared.candidates).toEqual(images)
	for (const { description } of images) expect(prepared.prompt).toContain(description)
	expect(prepared.prompt).toContain(JSON.stringify("Original scene\nwith a second line"))
	expect(prepared.prompt).not.toContain("write_file")
	expect(prepared.prompt).not.toContain("image-a")
})

it("keeps template-like text in descriptions verbatim", () => {
	writeFileSync(
		join(cwd, "available-images.json"),
		JSON.stringify([{ id: "a", description: "A shirt printed with {{scene_json}}" }, images[1]]),
	)
	const prepared = run("prepare") as { prompt: string }
	expect(prepared.prompt).toContain("A shirt printed with {{scene_json}}")
})

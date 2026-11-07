import { describe, expect, it } from "vitest"
import { expandToolArguments } from "./argument-paths"
import { expandPaths } from "../core/workspace"
import { mkdirSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { PLAYBOOKS_DIR } from "../core/paths"
import { deletePlaybook } from "../playbooks/definitions"

describe("verbatim memory arguments", () => {
	const literal = "I wrote ~/notes, @/archive, PLAYBOOK_CWD and Playbook_CWD('old-notes')."
	it("preserves memory tool evidence while ordinary file tools retain path expansion", () => {
		for (const name of [
			"mcp__songya__save_memory",
			"mcp__songya__save_entity",
			"mcp__songya__save_topic",
			"mcp__songya__save_story",
		])
			expect(expandToolArguments(name, { account: literal, metadata: { retelling: literal } }, "/tmp")).toEqual({
				account: literal,
				metadata: { retelling: literal },
			})
		expect(expandToolArguments("read_file", { path: "@/archive" }, "/tmp")).toEqual(
			expandPaths({ path: "@/archive" }, "/tmp"),
		)
	})

	it.each(["generate_image", "edit_image", "generate_video"])(
		"preserves scene text through the native %s entry point",
		(name) => {
			const args = {
				prompt: literal,
				...(name === "edit_image" ? { instruction: literal } : {}),
				entities: ["~/subject"],
				negative_prompt: literal,
			}
			const actual = expandToolArguments(name, args, "/tmp")
			expect(actual.prompt).toBe(literal)
			expect(actual.entities).toEqual(["~/subject"])
			expect(actual.negative_prompt).toBe(literal)
		},
	)

	it("leaves unknown playbooks on their existing path-expansion contract", () => {
		for (const playbook_id of ["nonexistent"])
			expect(expandToolArguments("run_playbook", { playbook_id, inputs: { prompt: "~/notes" } }, "/tmp")).toEqual(
				expandPaths({ playbook_id, inputs: { prompt: "~/notes" } }, "/tmp"),
			)
	})
	it("retains the chosen verbatim fields while the host resolves a cwd and metadata changes", () => {
		const id = "m33-verbatim-round-trip"
		const folder = join(PLAYBOOKS_DIR, id)
		mkdirSync(folder, { recursive: true })
		writeFileSync(join(folder, "playbook.js"), "// Disposable metadata fixture")
		writeFileSync(
			join(folder, "playbook.json"),
			JSON.stringify({ name: "M33 verbatim", verbatimInputs: ["prompt"] }),
		)
		const resolved: string[] = []
		try {
			const result = expandToolArguments(
				"run_playbook",
				{ playbook_id: id, inputs: { prompt: "~/literal scene", destination: "Playbook_CWD('target')" } },
				{
					workspace: "/tmp",
					playbookCwdResolver: (id) => {
						resolved.push(id)
						writeFileSync(
							join(folder, "playbook.json"),
							JSON.stringify({ name: "M33 verbatim", verbatimInputs: [] }),
						)
						return "/tmp/chosen"
					},
				},
			)
			expect(result).toEqual({
				playbook_id: id,
				inputs: { prompt: "~/literal scene", destination: "/tmp/chosen" },
			})
			expect(resolved).toEqual(["target"])
		} finally {
			expect(deletePlaybook(id)).toBe(true)
		}
	})
	it("keeps scene text and native entity arrays literal through every generation entry point", () => {
		for (const playbook_id of [
			"generate-clara-image",
			"Generate an image",
			"generate-clara-video",
			"Generate a video",
			"generation-references",
		])
			expect(
				expandToolArguments(
					"run_playbook",
					{ playbook_id, inputs: { prompt: literal, entities: [literal, "@/dog"], other: "@/archive" } },
					"/tmp",
				),
			).toEqual({
				playbook_id,
				inputs: {
					prompt: literal,
					entities: [literal, "@/dog"],
					...expandPaths({ other: "@/archive" }, "/tmp"),
				},
			})
		expect(
			expandToolArguments(
				"run_playbook",
				{ playbook_id: "identity-seeds", inputs: { prompt: literal, person: "~/dog" } },
				"/tmp",
			),
		).toEqual({ playbook_id: "identity-seeds", inputs: { prompt: literal, person: "~/dog" } })
		expect(
			expandToolArguments(
				"run_playbook",
				{ playbook_id: "generate-clara-video", inputs: { negative_prompt: literal } },
				"/tmp",
			),
		).toEqual({ playbook_id: "generate-clara-video", inputs: { negative_prompt: literal } })
	})
})

import { describe, expect, it } from "vitest"
import { expandToolArguments } from "./argument-paths"
import { expandPaths } from "../core/workspace"

describe("verbatim memory arguments", () => {
	const literal = "I wrote ~/notes, @/archive, PLAYBOOK_CWD and Playbook_CWD('old-notes')."
	it("preserves memory tool evidence while ordinary file tools retain path expansion", () => {
		for (const name of [
			"legacy_memory_prepare",
			"legacy_memory_store",
			"memory_record",
			"memory_query",
			"memory_vocabulary",
			"memory_graph",
		])
			expect(expandToolArguments(name, { account: literal, metadata: { retelling: literal } }, "/tmp")).toEqual({
				account: literal,
				metadata: { retelling: literal },
			})
		expect(expandToolArguments("read_file", { path: "@/archive" }, "/tmp")).toEqual(
			expandPaths({ path: "@/archive" }, "/tmp"),
		)
	})
	it("resolves ID and display-name declarations and preserves only declared inputs", () => {
		for (const playbook_id of ["capture-legacy-memory", "Capture legacy memory", "CAPTURE LEGACY MEMORY"])
			expect(
				expandToolArguments(
					"run_playbook",
					{ playbook_id, inputs: { account: literal, sources: literal, other: "@/archive" } },
					"/tmp",
				),
			).toEqual({
				playbook_id,
				inputs: { account: literal, sources: literal, ...expandPaths({ other: "@/archive" }, "/tmp") },
			})
	})
	it("leaves unknown playbooks on their existing path-expansion contract", () => {
		for (const playbook_id of ["nonexistent"])
			expect(expandToolArguments("run_playbook", { playbook_id, inputs: { prompt: "~/notes" } }, "/tmp")).toEqual(
				expandPaths({ playbook_id, inputs: { prompt: "~/notes" } }, "/tmp"),
			)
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

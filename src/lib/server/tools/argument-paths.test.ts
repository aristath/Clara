import { describe, expect, it } from "vitest"
import { expandToolArguments } from "./argument-paths"
import { expandPaths } from "../core/workspace"

describe("verbatim memory arguments", () => {
	const literal = "I wrote ~/notes, @/archive, PLAYBOOK_CWD and Playbook_CWD('old-notes')."
	it("preserves memory tool evidence while ordinary file tools retain path expansion", () => {
		for (const name of ["legacy_memory_prepare", "legacy_memory_store"])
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
	it("leaves existing and unknown playbooks on their existing path-expansion contract", () => {
		for (const playbook_id of ["identity-seeds", "nonexistent"])
			expect(expandToolArguments("run_playbook", { playbook_id, inputs: { prompt: "~/notes" } }, "/tmp")).toEqual(
				expandPaths({ playbook_id, inputs: { prompt: "~/notes" } }, "/tmp"),
			)
	})
})

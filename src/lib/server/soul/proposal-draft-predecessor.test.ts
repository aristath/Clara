import { expect, it } from "vitest"
import { readFileSync } from "node:fs"
import { createHash } from "node:crypto"
import type { SoulVoice } from "@clara/shared"
import type { IdentityVersion } from "../core/identity"
import { prepareSoulProposal } from "./proposal"

it("preserves actual complete-draft omissions and malformed-model feedback from TS", () => {
	const text = readFileSync("packages/identity/testdata/proposal-drafts-predecessor.json", "utf8")
	expect(
		createHash("sha256")
			.update(JSON.stringify(JSON.parse(text), null, 2) + "\n")
			.digest("hex"),
	).toBe("4de136250f566eaaa193f4449f7027886863af58d96435858bb4f869af96e7ad")
	const fixture = JSON.parse(text) as {
		cases: {
			name: string
			original: IdentityVersion
			args: Record<string, unknown>
			voice: SoulVoice
			value?: unknown
			error?: unknown
		}[]
	}
	expect(fixture.cases).toHaveLength(48)
	for (const row of fixture.cases) {
		let actual: unknown
		try {
			const result = prepareSoulProposal(row.original, row.args, row.voice, "draft")
			actual = {
				value: {
					definition: result.soulDefinition,
					view: result.proposedView,
					changes: result.changes,
					serialized: JSON.stringify(result.soulDefinition),
				},
			}
		} catch (error) {
			const caught = error as Error & { status?: number; body?: unknown }
			actual = {
				error: {
					name: caught.name,
					message: caught.message,
					...(caught.status !== undefined ? { status: caught.status, body: caught.body } : {}),
				},
			}
		}
		expect(actual, row.name).toStrictEqual(row.error ? { error: row.error } : { value: row.value })
	}
})

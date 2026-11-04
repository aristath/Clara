import { expect, it } from "vitest"
import { readFileSync } from "node:fs"
import { createHash } from "node:crypto"
import { coreSoul, validateSoulDefinition, type SoulDefinition, type SoulVoice } from "@clara/shared"
import type { IdentityVersion } from "../core/identity"
import { prepareSoulProposal } from "./proposal"

const fixture = "packages/identity/testdata/proposals-predecessor.json"
const predecessor = "75328bd4445bcb675e74c0730ad64f3ef30e5a35"

const original = (definition: SoulDefinition): IdentityVersion => ({
	version: 7,
	updatedAt: 1700000000123,
	content: "Stored identity",
	soulDefinition: definition,
})
const base = coreSoul("Original α😀\nKeep trailing spaces  \n")
const modular = validateSoulDefinition({
	modules: {
		...base.modules,
		"SOUL-Z.md": "Last",
		"SOUL-A1.md": "Numeric one",
		"SOUL-A10.md": "Numeric ten",
		"SOUL-A-SUBCONSCIOUS.md": "Private original",
	},
	compositions: {
		chat: ["SOUL-CORE.md", "SOUL-A1.md", "SOUL-Z.md"],
		subconscious: ["SOUL-CORE-SUBCONSCIOUS.md", "SOUL-A-SUBCONSCIOUS.md"],
		autonomy: ["SOUL-A-SUBCONSCIOUS.md", "SOUL-CORE-SUBCONSCIOUS.md"],
	},
})

it("matches proposal values, errors, ordering and change summaries captured from the actual TS implementation", () => {
	const cases: {
		name: string
		original: IdentityVersion | null
		args: Record<string, unknown>
		voice: SoulVoice
		value?: unknown
		error?: unknown
	}[] = []
	function sample(
		name: string,
		source: IdentityVersion | null,
		args: Record<string, unknown>,
		voice: SoulVoice = "front",
	) {
		const input = JSON.stringify([source, args])
		const row: (typeof cases)[number] = { name, original: source, args, voice }
		try {
			const prepared = prepareSoulProposal(source, args, voice),
				definition = prepared.soulDefinition
			row.value = {
				definition,
				view: prepared.proposedView,
				changes: prepared.changes,
				serialized: JSON.stringify(definition),
			}
		} catch (error) {
			const caught = error as Error & { status?: number; body?: unknown }
			row.error = { name: caught.name, message: caught.message, status: caught.status, body: caught.body }
		}
		expect(JSON.stringify([source, args]), name + " mutated input").toBe(input)
		cases.push(row)
	}
	for (const voice of ["front", "subconscious"] as const) {
		for (const [label, definition] of [
			["core", base],
			["modular", modular],
		] as const) {
			const source = original(definition),
				prefix = `${voice}-${label}`
			for (const [name, args] of Object.entries({
				unchanged: { modules: {} },
				absent: {},
				content: { content: "New α😀\n  " },
				mixed: { content: "New", modules: {} },
				invalidContent: { content: 5 },
				nullModules: { modules: null },
				arrayModules: { modules: [] },
				scalarModules: { modules: "text" },
				add: { modules: { "SOUL-NEW.md": "Body\u2028second\u2029\ud800" } },
				edit: { modules: { "SOUL-CORE.md": "Changed" } },
				removeCore: { modules: { "SOUL-CORE.md": null } },
				removeMissing: { modules: { "SOUL-MISSING.md": null } },
				physicalName: { modules: { "SOUL-CORE-SUBCONSCIOUS.md": "Foreign" } },
				badName: { modules: { "../outside.md": "Foreign" } },
				invalidBody: { modules: { "SOUL-NEW.md": 5 } },
				nullCompositions: { compositions: null },
				arrayCompositions: { compositions: [] },
				scalarCompositions: { compositions: "chat" },
				foreignComposition: {
					compositions: voice === "front" ? { autonomy: ["SOUL-CORE.md"] } : { chat: ["SOUL-CORE.md"] },
				},
				badComposition: { compositions: voice === "front" ? { chat: "text" } : { subconscious: "text" } },
				duplicateCore: {
					compositions:
						voice === "front"
							? { chat: ["SOUL-CORE.md", "SOUL-CORE.md"] }
							: { autonomy: ["SOUL-CORE.md", "SOUL-CORE.md"] },
				},
				missingCore: { compositions: voice === "front" ? { chat: [] } : { autonomy: [] } },
				unusedModule: { modules: { "SOUL-UNUSED.md": "Keep unused text" } },
				ordered: {
					modules: { "SOUL-B.md": "B", "SOUL-A.md": "A" },
					compositions:
						voice === "front"
							? { chat: ["SOUL-B.md", "SOUL-CORE.md", "SOUL-A.md"] }
							: { subconscious: ["SOUL-B.md", "SOUL-CORE.md", "SOUL-A.md"] },
				},
			}))
				sample(`${prefix}-${name}`, source, args, voice)
		}
	}
	sample("missing-original", null, { content: "First" })
	sample(
		"old-original-without-definition",
		{ version: 1, content: "Legacy document", updatedAt: 1 },
		{ content: "New" },
	)
	sample("remove-unused-module", original(modular), { modules: { "SOUL-A10.md": null } })
	sample("remove-referenced-module", original(modular), { modules: { "SOUL-Z.md": null } })
	sample("remove-module-and-reference", original(modular), {
		modules: { "SOUL-Z.md": null },
		compositions: { chat: ["SOUL-CORE.md", "SOUL-A1.md"] },
	})
	sample("numeric-module-order", original(base), {
		modules: { "SOUL-X10.md": "ten", "SOUL-X2.md": "two", "SOUL-X-1.md": "hyphen" },
	})
	const captured = JSON.parse(JSON.stringify({ predecessor, cases })) as unknown
	const expected: unknown = JSON.parse(readFileSync(fixture, "utf8"))
	expect(
		createHash("sha256")
			.update(JSON.stringify(expected, null, 2) + "\n")
			.digest("hex"),
	).toBe("b119b747a3eb3b3d25ea3e0eaa5e37688a410fd0a94c990abd4c2fa23fd9f241")
	expect(captured).toStrictEqual(expected)
})

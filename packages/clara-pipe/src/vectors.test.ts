import { readFile } from "node:fs/promises"
import { fileURLToPath } from "node:url"
import { describe, expect, it } from "vitest"
import { canonicalJson, canonicalJsonLoose, sha256Hex } from "./canonical.ts"
import { FrameParser } from "./frames.ts"
import type { CanonicalVectorCase, FrameVectorCase, SyncVectorCase } from "./vectors.ts"
import { buildStore, hexToBytes, runSyncStep } from "./vectors.ts"

const vectorsDir = fileURLToPath(new URL("../vectors", import.meta.url))
const load = async (name: string): Promise<unknown> => JSON.parse(await readFile(`${vectorsDir}/${name}`, "utf8"))

const canonicalCases = (await load("canonical.json")) as CanonicalVectorCase[]
const canonicalLooseCases = (await load("canonical-loose.json")) as CanonicalVectorCase[]
const frameCases = (await load("frames.json")) as FrameVectorCase[]
const syncCases = (await load("sync.json")) as SyncVectorCase[]

describe("vectors: canonical (cross-language pins)", () => {
	for (const c of canonicalCases) {
		it(c.name, async () => {
			const canonical = canonicalJson(c.input)
			expect(canonical).toBe(c.expect.canonical)
			expect(await sha256Hex(canonical)).toBe(c.expect.sha256)
		})
	}
})

describe("vectors: canonical-loose (JSON-column contents, cross-language pins)", () => {
	for (const c of canonicalLooseCases) {
		it(c.name, async () => {
			const canonical = canonicalJsonLoose(c.input)
			expect(canonical).toBe(c.expect.canonical)
			expect(await sha256Hex(canonical)).toBe(c.expect.sha256)
		})
	}
})

const ERROR_PATTERNS: Record<string, RegExp> = {
	"bad-magic": /bad magic/,
	"oversized-length": /exceeds max/,
	"invalid-utf8": /not valid UTF-8/,
	"non-object-json": /not a JSON object/,
	"invalid-json": /not valid JSON/,
	"missing-seq": /'seq'/,
}

describe("vectors: frames (cross-language pins)", () => {
	for (const c of frameCases) {
		it(`${c.name} (whole)`, () => {
			const parser = new FrameParser()
			if ("error" in c.expect) {
				expect(() => parser.feed(hexToBytes(c.hex))).toThrow(ERROR_PATTERNS[c.expect.error] ?? /./)
			} else {
				expect(parser.feed(hexToBytes(c.hex))).toEqual(c.expect.frames)
			}
		})
		if (c.chunks && "frames" in c.expect) {
			const chunks = c.chunks
			const expectedFrames = c.expect.frames
			it(`${c.name} (split delivery)`, () => {
				const parser = new FrameParser()
				const frames = chunks.flatMap((chunk) => parser.feed(hexToBytes(chunk)))
				expect(frames).toEqual(expectedFrames)
			})
		}
	}
})

describe("vectors: sync (cross-language pins)", () => {
	for (const v of syncCases) {
		it(v.name, async () => {
			const store = buildStore(v.store)
			for (const [stepIndex, step] of v.steps.entries()) {
				const res = await runSyncStep(store, step)
				expect(res.truncated, `step ${stepIndex}: truncated`).toBe(step.expect.truncated)
				// The byte-for-byte pins: canonical form + digest.
				expect(canonicalJson(res.entities), `step ${stepIndex}: canonical`).toBe(step.expect.canonical)
				expect(res.batchSha256, `step ${stepIndex}: batchSha256`).toBe(step.expect.batchSha256)
				// Per-entity expectations.
				for (const [entity, expectEntity] of Object.entries(step.expect)) {
					if (entity === "truncated" || entity === "canonical" || entity === "batchSha256") continue
					const delta = res.entities[entity]
					expect(delta, `step ${stepIndex}: ${entity} present`).toBeDefined()
					if (delta?.kind === "log") {
						const e = expectEntity as {
							addedIds: number[]
							added: unknown[]
							deleted: number[]
							cursor: { id: number; del: number }
						}
						expect(
							delta.added.map((r) => r.id ?? r.rowid),
							`step ${stepIndex}: ${entity} addedIds`,
						).toEqual(e.addedIds)
						expect(delta.added, `step ${stepIndex}: ${entity} added`).toEqual(e.added)
						expect(delta.deleted, `step ${stepIndex}: ${entity} deleted`).toEqual(e.deleted)
						expect(delta.cursor, `step ${stepIndex}: ${entity} cursor`).toEqual(e.cursor)
					} else if (delta?.kind === "state") {
						const e = expectEntity as { version: string; snapshot?: unknown }
						expect(delta.version, `step ${stepIndex}: ${entity} version`).toBe(e.version)
						expect(delta.snapshot ?? undefined, `step ${stepIndex}: ${entity} snapshot`).toEqual(
							e.snapshot ?? undefined,
						)
					}
				}
			}
		})
	}
})

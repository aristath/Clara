import { describe, expect, it } from "vitest"
import { canonicalJson, canonicalSha256Hex, sha256Hex } from "./canonical.ts"

describe("canonicalJson", () => {
	it("serializes primitives", () => {
		expect(canonicalJson(null)).toBe("null")
		expect(canonicalJson(true)).toBe("true")
		expect(canonicalJson(false)).toBe("false")
		expect(canonicalJson(0)).toBe("0")
		expect(canonicalJson(-42)).toBe("-42")
		expect(canonicalJson(-0)).toBe("0")
		expect(canonicalJson("hi")).toBe('"hi"')
	})

	it("sorts object keys (insertion order must not matter)", () => {
		const a = canonicalJson({ b: 1, a: 2, c: { d: 3, b: 4 } })
		const b = canonicalJson({ a: 2, c: { b: 4, d: 3 }, b: 1 })
		expect(a).toBe(b)
		expect(a).toBe('{"a":2,"b":1,"c":{"b":4,"d":3}}')
	})

	it("escapes only what RFC 8259 requires; keeps non-ASCII as UTF-8", () => {
		expect(canonicalJson('quote " backslash \\ tab\t newline\n ctrl')).toBe(
			'"quote \\" backslash \\\\ tab\\t newline\\n ctrl\\u0001"',
		)
		expect(canonicalJson("é 中文 emoji ✨")).toBe('"é 中文 emoji ✨"')
	})

	it("preserves array order and nests correctly", () => {
		expect(canonicalJson([1, [2, { z: 0, a: null }], "x"])).toBe('[1,[2,{"a":null,"z":0}],"x"]')
	})

	it("rejects non-safe integers, non-finite numbers, and undefined values", () => {
		expect(() => canonicalJson({ x: 0.5 })).toThrow(/safe integers/)
		expect(() => canonicalJson({ x: Number.MAX_SAFE_INTEGER + 1 })).toThrow(/safe integers/)
		expect(() => canonicalJson({ x: Infinity })).toThrow(/non-finite/)
		expect(() => canonicalJson({ x: undefined })).toThrow(/unsupported/)
	})

	it("is stable across key insertion permutations", () => {
		const v = { a: 1, b: "two", c: [3, 4], d: { e: true, f: null } }
		const permuted: Record<string, unknown> = {}
		for (const k of ["d", "c", "a", "b"]) permuted[k] = v[k as keyof typeof v]
		expect(canonicalJson(v)).toBe(canonicalJson(permuted))
	})
})

describe("sha256", () => {
	it("matches known digests (vectors are language-agnostic pins)", async () => {
		// NIST test vectors
		expect(await sha256Hex("")).toBe("e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855")
		expect(await sha256Hex("abc")).toBe("ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad")
	})

	it("canonicalSha256Hex hashes the canonical form, not the raw text", async () => {
		const a = await canonicalSha256Hex({ b: 1, a: "two" })
		const b = await canonicalSha256Hex({ a: "two", b: 1 })
		expect(a).toBe(b)
		// The canonical form is '{"a":"two","b":1}' — pin its digest so Kotlin matches byte-for-byte.
		expect(a).toBe(await sha256Hex('{"a":"two","b":1}'))
	})
})

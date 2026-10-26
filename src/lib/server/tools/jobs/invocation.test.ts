import { expect, it } from "vitest"
import { invocationFingerprint } from "./invocation"
it("fingerprints exact normalized inputs independently of object key order", () => {
	expect(invocationFingerprint({ model: "krea", parameters: { seed: -1, steps: 8 }, references: ["a", "b"] })).toBe(
		invocationFingerprint({ references: ["a", "b"], parameters: { steps: 8, seed: -1 }, model: "krea" }),
	)
	expect(invocationFingerprint({ prompt: "a" })).not.toBe(invocationFingerprint({ prompt: "b" }))
	expect(invocationFingerprint({ references: ["a", "b"] })).not.toBe(
		invocationFingerprint({ references: ["b", "a"] }),
	)
})

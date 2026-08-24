import { generateKeyPairSync, sign } from "node:crypto"
import { describe, expect, it } from "vitest"
import { phoneAuthMessage, verifyPhoneAuth } from "./pipe-server"

describe("pipe phone possession proof", () => {
	it("accepts the paired phone key only for the current challenge", () => {
		const { publicKey, privateKey } = generateKeyPairSync("ed25519")
		const spki = publicKey.export({ format: "der", type: "spki" }) as Buffer
		const phonePubkey = spki.subarray(spki.length - 32).toString("base64")
		const challenge = "fresh-server-challenge"
		const signature = sign(null, phoneAuthMessage(challenge, phonePubkey), privateKey).toString("base64")

		expect(verifyPhoneAuth(phonePubkey, signature, challenge)).toBe(true)
		expect(verifyPhoneAuth(phonePubkey, signature, "another-challenge")).toBe(false)
	})

	it("rejects copied public keys, malformed signatures, and malformed keys", () => {
		const owner = generateKeyPairSync("ed25519")
		const attacker = generateKeyPairSync("ed25519")
		const spki = owner.publicKey.export({ format: "der", type: "spki" }) as Buffer
		const phonePubkey = spki.subarray(spki.length - 32).toString("base64")
		const challenge = "challenge"
		const forged = sign(null, phoneAuthMessage(challenge, phonePubkey), attacker.privateKey).toString("base64")

		expect(verifyPhoneAuth(phonePubkey, forged, challenge)).toBe(false)
		expect(verifyPhoneAuth(phonePubkey, "not-base64", challenge)).toBe(false)
		expect(verifyPhoneAuth("too-short", forged, challenge)).toBe(false)
	})
})

import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { existsSync, mkdirSync, writeFileSync } from "node:fs"
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest"

let dir: string

beforeAll(() => {
	dir = mkdtempSync(join(tmpdir(), "clara-edge-test-"))
	vi.resetModules()
	vi.doMock("$lib/server/core/paths", () => ({
		CLARA_DIR: dir,
		SHARED_DIR: join(dir, "shared"),
		USERS_DIR: join(dir, "users"),
		CLARA_SCOPE_ID: "clara",
		GLOBAL_TASK_USER_ID: "clara",
		SHARED_MEMORY_USER_ID: "clara",
	}))
})

afterAll(() => {
	rmSync(dir, { recursive: true, force: true })
})

describe("paired devices store", () => {
	it("registers, finds, repairs, and revokes devices", async () => {
		const { createAppDb } = await import("$lib/server/core/app-db/index")
		const app = createAppDb(join(dir, "devices-app.sqlite"))

		const id = app.registerDevice("pub-1", "phone", "ari")
		expect(id).toBeTypeOf("number")
		const deviceId = id!

		// Duplicate live pubkey is rejected.
		expect(app.registerDevice("pub-1", "other", "ari")).toBeNull()

		const found = app.findDeviceByPubkey("pub-1")
		expect(found?.user).toBe("ari")
		expect(found?.revoked).toBe(false)
		expect(found?.label).toBe("phone")

		// Token lookup (bridge auth path).
		const row = app.db.prepare(`SELECT token FROM paired_devices WHERE pubkey = ?`).get("pub-1") as {
			token: string
		}
		expect(app.findDeviceByToken(row.token)?.pubkey).toBe("pub-1")

		// Revoke: find returns null (live-only), list still shows it as revoked.
		expect(app.revokeDevice(deviceId)).toBe(true)
		expect(app.findDeviceByPubkey("pub-1")).toBeNull()
		expect(app.findDeviceByToken(row.token)).toBeNull()
		const list = app.listDevices()
		expect(list).toHaveLength(1)
		expect(list[0].revoked).toBe(true)

		// Re-pairing (repair) re-activates with a fresh token.
		expect(app.repairDevice("pub-1", "phone-2", "ari")).toBe(true)
		const repaired = app.findDeviceByPubkey("pub-1")
		expect(repaired?.label).toBe("phone-2")
		expect(repaired?.revoked).toBe(false)
		const newTokenRow = app.db.prepare(`SELECT token FROM paired_devices WHERE pubkey = ?`).get("pub-1") as {
			token: string
		}
		expect(newTokenRow.token).not.toBe(row.token)

		// Revoke-all.
		app.registerDevice("pub-2", "tablet", "ari")
		expect(app.revokeAllDevices()).toBe(2)
		expect(app.listDevices().every((d) => d.revoked)).toBe(true)
	})

	it("scopes listing by user", async () => {
		const { createAppDb } = await import("$lib/server/core/app-db/index")
		const app = createAppDb(join(dir, "devices-scoped.sqlite"))
		app.registerDevice("pub-a", "a", "ari")
		app.registerDevice("pub-b", "b", "boris")
		expect(app.listDevices()).toHaveLength(2)
		expect(app.listDevices("ari")).toHaveLength(1)
		expect(app.listDevices("ari")[0].pubkey).toBe("pub-a")
	})
})

describe("box identity", () => {
	it("creates the Ed25519 identity once and keeps it stable (QR carries the pubkey)", async () => {
		const { getBoxIdentity, pipeQrPayload } = await import("$lib/server/edge/identity")
		const first = getBoxIdentity()
		expect(existsSync(first.keyPath)).toBe(true)
		expect(existsSync(first.certPath)).toBe(true)
		expect(first.publicKeyBase64).toBeTypeOf("string")
		expect(first.publicKeyBase64.length).toBeGreaterThan(40)

		// Second call: same identity (never regenerated).
		const second = getBoxIdentity()
		expect(second.publicKeyBase64).toBe(first.publicKeyBase64)

		// The cert carries the identity pubkey (what the phone pins).
		const { X509Certificate } = await import("node:crypto")
		const { readFileSync } = await import("node:fs")
		const cert = new X509Certificate(readFileSync(first.certPath, "utf8"))
		const spki = cert.publicKey.export({ type: "spki", format: "der" }) as Buffer
		expect(spki.subarray(spki.length - 32).toString("base64")).toBe(first.publicKeyBase64)

		// QR payload v3: identity + Tor onion (the sole transport and not
		// derivable from the pubkey, so it must be carried) + one-time
		// pairing token. (Query values are percent-encoded — base64's += —
		// the app decodes them with URLSearchParams.)
		const payload = pipeQrPayload(4100, {
			onion: "xajmcc2cnvkifb4muio4wveo4bkoszhzzgthub5ql2v4lhujazuli7id.onion",
			token: "tok123",
			expiresAt: 1780000000000,
		})
		const [scheme, query] = payload.split("?")
		expect(scheme).toBe("clara-pipe://v3")
		const params = new URLSearchParams(query ?? "")
		expect(params.get("pk")).toBe(first.publicKeyBase64)
		expect(params.has("host")).toBe(false)
		expect(params.get("port")).toBe("4100")
		expect(params.get("onion")).toBe("xajmcc2cnvkifb4muio4wveo4bkoszhzzgthub5ql2v4lhujazuli7id.onion")
		expect(params.get("token")).toBe("tok123")
		expect(params.get("exp")).toBe("1780000000000")
	})

	it("creates Cloudflare QR payloads without exposing the bearer in status", async () => {
		const { edgeDir } = await import("$lib/server/edge/identity")
		mkdirSync(edgeDir(), { recursive: true })
		writeFileSync(
			join(edgeDir(), "cloudflare-proxy.json"),
			JSON.stringify({
				host: "clara.aristath.com",
				port: 44444,
				path: "/api/pipe/ws",
				users: ["aristath", "daphne"],
				defaultUser: "aristath",
				bearerToken: "bearer_token_12345678901234567890",
			}),
		)

		const { loadCloudflareProxyConfig, publicCloudflarePipeUrl, cloudflareProxyState } =
			await import("$lib/server/edge/cloudflare-proxy")
		const { pipeCloudflareQrPayload } = await import("$lib/server/edge/identity")
		const config = loadCloudflareProxyConfig()
		expect(config?.users).toEqual(["aristath", "daphne"])
		expect(config && publicCloudflarePipeUrl(config)).toBe("wss://clara.aristath.com/api/pipe/ws")

		const payload = pipeCloudflareQrPayload({
			url: "wss://clara.aristath.com/api/pipe/ws",
			user: "aristath",
			bearerToken: "bearer_token_12345678901234567890",
			token: "pairing_token_1234567890",
			expiresAt: 1780000000000,
		})
		const [scheme, query] = payload.split("?")
		expect(scheme).toBe("clara-pipe://v4")
		const params = new URLSearchParams(query ?? "")
		expect(params.get("url")).toBe("wss://clara.aristath.com/api/pipe/ws")
		expect(params.get("user")).toBe("aristath")
		expect(params.get("bearer")).toBe("bearer_token_12345678901234567890")

		expect(JSON.stringify(cloudflareProxyState())).not.toContain("bearer_token")
	})
})

describe("pairing tokens (QR pairing)", () => {
	it("issues single-use, TTL-bound tokens bound to a user", async () => {
		const { issuePairingToken, consumePairingToken } = await import("$lib/server/edge/pairing")
		const t0 = 1_000_000_000_000
		const { token, expiresAt } = issuePairingToken("ari", t0)
		expect(expiresAt).toBe(t0 + 5 * 60_000)

		// Consumes to the bound user, exactly once.
		expect(consumePairingToken(token, t0 + 1000)).toBe("ari")
		expect(consumePairingToken(token, t0 + 2000)).toBeNull()

		// Unknown token → null.
		expect(consumePairingToken("nope", t0)).toBeNull()

		// Expired tokens are rejected (and not consumed for a later valid use).
		const late = issuePairingToken("ari", t0)
		expect(consumePairingToken(late.token, t0 + 5 * 60_000)).toBeNull()
	})
})

describe("pipe TLS certificate (identity CA + P-256 leaf)", () => {
	it("issues a P-256 leaf signed by the Ed25519 identity, idempotently", async () => {
		const { getBoxIdentity, ensurePipeCert } = await import("$lib/server/edge/identity")
		const { X509Certificate, createPublicKey, generateKeyPairSync } = await import("node:crypto")

		const identity = getBoxIdentity()
		const cert1 = ensurePipeCert()
		// verify() takes a PUBLIC key: the identity's own SPKI.
		const identityPub = createPublicKey(identity.publicKeyPem)

		// Root: self-signed CA over the identity key.
		const root = new X509Certificate(cert1.rootCertPem)
		expect(root.ca).toBe(true)
		expect(root.verify(identityPub)).toBe(true)
		const rootSpki = root.publicKey.export({ type: "spki", format: "der" }) as Buffer
		const idSpki = identityPub.export({ type: "spki", format: "der" }) as Buffer
		expect(rootSpki.equals(idSpki)).toBe(true)

		// Leaf: P-256, issued by the identity (the pin proof the phone runs).
		const leaf = new X509Certificate(cert1.leafCertPem)
		expect(leaf.ca).toBe(false)
		expect(leaf.publicKey.asymmetricKeyType).toBe("ec")
		expect(leaf.verify(identityPub)).toBe(true)

		// The pin model the phone implements: pinned raw 32-byte Ed25519
		// pubkey → SPKI → leaf.verify(key).
		const rawPub = Buffer.from(identity.publicKeyBase64, "base64")
		const pinnedSpki = Buffer.concat([Buffer.from("302a300506032b6570032100", "hex"), rawPub])
		const pinnedKey = createPublicKey({ key: pinnedSpki, format: "der", type: "spki" })
		expect(leaf.verify(pinnedKey)).toBe(true)

		// A leaf from a DIFFERENT identity must not verify (forgery check).
		// NOTE: verify() returns a boolean — it does not throw on a bad signature.
		const other = generateKeyPairSync("ed25519")
		const otherSpki = other.publicKey.export({ type: "spki", format: "der" }) as Buffer
		const otherPinned = createPublicKey({ key: otherSpki, format: "der", type: "spki" })
		expect(leaf.verify(otherPinned)).toBe(false)

		// Idempotent: the leaf key persists (not in the pin — stable, cheap).
		const cert2 = ensurePipeCert()
		expect(cert2.leafKeyPem).toBe(cert1.leafKeyPem)
		expect(cert2.leafCertPem).toBe(cert1.leafCertPem)
		expect(cert2.rootCertPem).toBe(cert1.rootCertPem)
	})
})

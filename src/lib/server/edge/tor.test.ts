import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest"
import { generateKeyPairSync } from "node:crypto"

let dir: string

beforeAll(() => {
	dir = mkdtempSync(join(tmpdir(), "clara-tor-test-"))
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

async function importTor() {
	return import("./tor")
}

async function poll<T>(fn: () => T, pred: (v: T) => boolean, timeoutMs = 5_000): Promise<T> {
	const start = Date.now()
	for (;;) {
		const v = fn()
		if (pred(v)) return v
		if (Date.now() - start > timeoutMs) throw new Error("poll timeout")
		await new Promise((r) => setTimeout(r, 10))
	}
}

function writeFakeTor(path: string, onionChar = "a"): void {
	const script = `#!/usr/bin/env bash
cfg="$2"
dir=$(sed -n 's/^HiddenServiceDir //p' "$cfg")
echo $$ > "$dir/.fake_pid"
if [ -f "$dir/.crash_next" ]; then
  rm -f "$dir/.crash_next"
  exit 1
fi
sleep 0.05
printf '${onionChar}%.0s' {1..56} > "$dir/hostname"
echo ".onion" >> "$dir/hostname"
echo "Bootstrapped 100% (DONE)"
sleep 30
`
	writeFileSync(path, script, { mode: 0o755 })
}

describe("tor supervisor", () => {
	it("base32 encodes per RFC 4648 (no padding)", async () => {
		const { base32Encode } = await importTor()
		expect(base32Encode(Buffer.from([]))).toBe("")
		expect(base32Encode(Buffer.from("f"))).toBe("MY")
		expect(base32Encode(Buffer.from("fo"))).toBe("MZXQ")
		expect(base32Encode(Buffer.from("foo"))).toBe("MZXW6")
		expect(base32Encode(Buffer.from("foob"))).toBe("MZXW6YQ")
		expect(base32Encode(Buffer.from("fooba"))).toBe("MZXW6YTB")
		expect(base32Encode(Buffer.from("foobar"))).toBe("MZXW6YTBOI")
		// 32-byte key → exactly 52 chars (no padding)
		expect(base32Encode(Buffer.alloc(32)).length).toBe(52)
	})

	it("extracts the raw Ed25519 seed from a PKCS8 PEM", async () => {
		const { seedFromKeyPem } = await importTor()
		const { privateKey } = generateKeyPairSync("ed25519")
		const pem = privateKey.export({ type: "pkcs8", format: "pem" })
		const seed = Buffer.from(seedFromKeyPem(pem), "base64")
		expect(seed.length).toBe(32)
		// Prove it's THE seed: rebuild the key from seed (PKCS8 ed25519 prefix)
		// and check the full PKCS8 DER matches the original private key.
		const prefix = Buffer.from("302e020100300506032b657004220420", "hex")
		const { createPrivateKey } = await import("node:crypto")
		const rebuilt = createPrivateKey({
			key: Buffer.concat([prefix, seed]),
			format: "der",
			type: "pkcs8",
		})
		const rebuiltDer = rebuilt.export({ type: "pkcs8", format: "der" }) as Buffer
		const originalDer = privateKey.export({ type: "pkcs8", format: "der" }) as Buffer
		expect(rebuiltDer.equals(originalDer)).toBe(true)
	})

	it("removes an invalid (non-tor) secret key so tor can regenerate", async () => {
		// Regression: legacy supervisor versions wrote base32/`ed25519:`
		// text files that tor 0.4.9 does NOT accept — and an existing
		// invalid file also blocks tor's own regeneration ("broken state.
		// Dying."). The supervisor must remove anything that is not
		// tor's own binary key format before spawning.
		const tor = await importTor()
		const fake = join(dir, "fake-tor-badkey")
		writeFakeTor(fake)
		const secretKey = join(dir, "edge", "tor", "hs", "hs_ed25519_secret_key")
		tor.startTorSupervisor(4196, {
			torBinary: fake,
			backoffMs: [10],
		})
		// A legacy invalid file (base32 text) placed where tor's own key
		// would be — tor refuses to load this AND to regenerate over it.
		await tor.stopTorSupervisor()
		writeFileSync(
			secretKey,
			"Z5AJ72XRPJUFQKWD52O4X745WWOG2ZCKM26KOVVVYTXZKBAQIQ5TQV2FELHNR4M73L6O5UF3VRKVY265BP7SBMZ5FZVTV6AKPJIGSUYAAA",
		)
		const state2 = tor.startTorSupervisor(4196, {
			torBinary: fake,
			backoffMs: [10],
		})
		await poll(
			() => state2,
			(s) => s.running && s.onionAddress !== null,
			10_000,
		)
		// The invalid file was removed (tor's fake stands in for regeneration).
		expect(existsSync(secretKey)).toBe(false)
		expect(state2.onionAddress).toMatch(/^[a-z0-9]{56}\.onion$/)
		await tor.stopTorSupervisor()
	})

	it("builds the torrc with the loopback pipe mapping", async () => {
		const { buildTorrc } = await importTor()
		const torrc = buildTorrc(4100)
		expect(torrc).toContain("HiddenServicePort 4100 127.0.0.1:4100")
		expect(torrc).toContain("SocksPort 0")
		expect(torrc).toContain("ControlPort 0")
		expect(torrc).toContain("Log notice stdout")
	})

	it("starts, reports the onion, and leaves no orphan on stop", async () => {
		const tor = await importTor()
		const fake = join(dir, "fake-tor")
		writeFakeTor(fake)
		const events: string[] = []
		const state = tor.startTorSupervisor(4199, {
			torBinary: fake,
			backoffMs: [10],
			onEvent: (type) => {
				events.push(type)
			},
		})
		await poll(
			() => state,
			(s) => s.running && s.onionAddress !== null,
		)
		expect(state.onionAddress).toMatch(/^[a-z0-9]{56}\.onion$/)
		expect(events).toContain("edge.tor.ready")

		await tor.stopTorSupervisor()
		expect(tor.torState().running).toBe(false)
		// No orphan: the fake tor (bash → sleep 30) must be fully dead.
		const pidFile = join(dir, "edge", "tor", "hs", ".fake_pid")
		const pid = Number(readFileSync(pidFile, "utf8").trim())
		expect(() => process.kill(pid, 0)).toThrow()
	})

	it("restarts with backoff after a crash", async () => {
		const tor = await importTor()
		const fake = join(dir, "fake-tor-crash")
		writeFakeTor(fake)
		// Arm exactly one crash: the fake tor consumes the flag on first spawn.
		writeFileSync(join(dir, "edge", "tor", "hs", ".crash_next"), "")
		const events: string[] = []
		const state = tor.startTorSupervisor(4198, {
			torBinary: fake,
			backoffMs: [10],
			onEvent: (type) => {
				events.push(type)
			},
		})
		await poll(
			() => state,
			(s) => s.running && s.onionAddress !== null,
			10_000,
		)
		expect(events).toContain("edge.tor.restarting")
		expect(events).toContain("edge.tor.ready")
		await tor.stopTorSupervisor()
	})

	it("clears stale derived key files that mismatch the secret key", async () => {
		// Regression: tor 0.4.9 refuses to load the secret key while an
		// hs_ed25519_public_key from a DIFFERENT generation is present
		// ("set_options(): Bug: ... broken state. Dying.") and blocks
		// regeneration. The supervisor must delete the derived files
		// (tor re-derives them from the secret key) before spawning.
		const tor = await importTor()
		const fake = join(dir, "fake-tor-stale")
		writeFakeTor(fake)
		const staleKey = join(dir, "edge", "tor", "hs", "hs_ed25519_public_key")
		tor.startTorSupervisor(4197, { torBinary: fake, backoffMs: [10] })
		await tor.stopTorSupervisor()
		writeFileSync(staleKey, "STALE-PUBLIC-KEY-FROM-OLD-GENERATION\n", { mode: 0o600 })
		const state = tor.startTorSupervisor(4197, { torBinary: fake, backoffMs: [10] })
		await poll(
			() => state,
			(s) => s.running && s.onionAddress !== null,
			10_000,
		)
		expect(existsSync(staleKey)).toBe(false)
		expect(state.onionAddress).toMatch(/^[a-z0-9]{56}\.onion$/)
		await tor.stopTorSupervisor()
	})

	it("refuses to advertise a silently rotated onion identity", async () => {
		const tor = await importTor()
		const fake = join(dir, "fake-tor-rotated")
		writeFakeTor(fake, "b")
		const expectedPath = join(dir, "edge", "tor", "expected-onion")
		writeFileSync(expectedPath, `${"a".repeat(56)}.onion\n`, { mode: 0o600 })
		const events: string[] = []
		const state = tor.startTorSupervisor(4195, {
			torBinary: fake,
			backoffMs: [10],
			onEvent: (type) => events.push(type),
		})

		await poll(
			() => events,
			(items) => items.includes("edge.tor.identity_changed"),
		)
		expect(state.running).toBe(false)
		expect(state.onionAddress).toBeNull()
		expect(readFileSync(expectedPath, "utf8").trim()).toBe(`${"a".repeat(56)}.onion`)
		await tor.stopTorSupervisor()
	})
})

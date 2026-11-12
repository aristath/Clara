import { afterAll, afterEach, beforeEach, expect, it, vi } from "vitest"
import { generateKeyPairSync, sign } from "node:crypto"
import { chmodSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs"
import { once } from "node:events"
import { dirname, join } from "node:path"
import { tmpdir } from "node:os"
import type { Worker } from "node:worker_threads"
import type { startCoreTestOwner } from "../../../server/test-core-owner"

const fixture = vi.hoisted(() => ({
	owner: undefined as Awaited<ReturnType<typeof startCoreTestOwner>> | undefined,
	worker: undefined as Worker | undefined,
	loseReply: false,
}))
vi.mock("node:worker_threads", async (original) => {
	const actual = await original<typeof import("node:worker_threads")>()
	return {
		...actual,
		Worker: class extends actual.Worker {
			constructor(filename: string | URL, options?: import("node:worker_threads").WorkerOptions) {
				super(filename, options)
				const data = options?.workerData as { script?: unknown } | undefined
				if (typeof data?.script === "string" && data.script.endsWith("/core-owner-client.mjs"))
					fixture.worker = this
			}
		},
	}
})
vi.mock("./go-engine.ts", async (original) => {
	const actual = await original<typeof import("./go-engine.ts")>()
	const { startCoreTestOwner } = await import("../../../server/test-core-owner")
	fixture.owner = await startCoreTestOwner()
	return {
		...actual,
		createGoQuery: (executable: () => string, script: () => string) => {
			const address = JSON.parse(executable()) as { socketPath: string; path: string }
			const native = address.path === "/_clara/effects"
			const query = actual.createGoQuery(
				() =>
					JSON.stringify({
						socketPath: native ? fixture.owner!.nativeSocketPath : fixture.owner!.socketPath,
						path: address.path,
					}),
				script,
			)
			const wrapped = <T>(request: Record<string, unknown>): T => {
				const reply = query<T>(native ? { ...request, _testRoot: dirname(address.socketPath) } : request)
				if (
					request.command === "finish" &&
					fixture.loseReply &&
					reply &&
					typeof reply === "object" &&
					!("error" in reply)
				) {
					fixture.loseReply = false
					throw new actual.GoTransportError("Accepted authentication reply lost")
				}
				return reply
			}
			return Object.assign(wrapped, { async: query.async })
		},
	}
})
import { authCall } from "./auth-engine"
import { mobileAuthCall } from "../mobile/devices-test-support"
let root: string
const at = 10000
const mobile = <T>(command: string, input: Record<string, unknown> = {}, now = at) =>
	mobileAuthCall<T>(command, input, now, { root })
const call = <T>(op: string, args: Record<string, unknown> = {}) => authCall<T>(op, args, { root })
const registry = () =>
	JSON.parse(readFileSync(join(root, "shared/paired-devices.json"), "utf8")) as {
		revision: number
		nextId: number
		devices: { id: number; token: string; last_seen: number }[]
	}
function proof(publicKey?: string, keys = generateKeyPairSync("ec", { namedCurve: "prime256v1" }), pair = true) {
	publicKey ??= keys.publicKey.export({ type: "spki", format: "der" }).toString("base64")
	const token = pair ? mobile<{ token: string }>("issue", { userId: "user-1" }).token : undefined
	const challenge = mobile<{ id: string; message: string }>("begin", {
		publicKey,
		...(token ? { pairingToken: token } : {}),
	})
	return {
		keys,
		publicKey,
		token,
		response: {
			id: challenge.id,
			signature: sign("sha256", Buffer.from(challenge.message), keys.privateKey).toString("base64"),
		},
	}
}
const finish = (response: ReturnType<typeof proof>["response"]) => mobile<{ handoff: string }>("finish", response)
const redeem = (handoff: string) =>
	mobile<{ cookie: string; device: { id: number; user: string } }>("redeem", { handoff })
async function replaceTransport(reconnect = true) {
	const worker = fixture.worker
	expect(worker, "the actual IO supervisor must exist").toBeDefined()
	const exited = once(worker!, "exit")
	worker!.postMessage("stop")
	await exited
	if (reconnect)
		await vi.waitFor(() => {
			// Observe replacement with a pure read, without replaying a proof.
			call("secret")
			expect(fixture.worker).not.toBe(worker)
		})
}
beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "mobile-recovery-"))
	vi.spyOn(Date, "now").mockReturnValue(at)
	fixture.loseReply = false
	call("secret")
})
afterEach(() => {
	vi.restoreAllMocks()
	rmSync(root, { recursive: true, force: true })
})
afterAll(async () => {
	if (fixture.worker && fixture.worker.threadId !== -1) await replaceTransport(false)
	await fixture.owner?.close()
})

it("keeps grants, challenges, handoffs and signed sessions through actual IO-worker replacement", async () => {
	const p = proof()
	await replaceTransport()
	const result = finish(p.response)
	await replaceTransport()
	const session = redeem(result.handoff)
	await replaceTransport()
	expect(mobile("verify", { cookie: session.cookie })).toMatchObject({ user: "user-1" })
	expect(() => finish(p.response)).toThrow("already used")
	expect(() => redeem(result.handoff)).toThrow("already used")
	expect(mobile("consume", { token: p.token })).toBeNull()
	expect(registry()).toMatchObject({ revision: 2, nextId: 2, devices: [expect.objectContaining({ id: 1 })] })
})
it("retains failed-proof consumption through transport replacement while malformed attempts remain retryable", async () => {
	const p = proof()
	expect(() => finish({ ...p.response, signature: "not-base64!" })).toThrow("Invalid authentication response")
	expect(() => finish({ ...p.response, signature: "AAAA" })).toThrow("signature rejected")
	await replaceTransport()
	expect(() => finish(p.response)).toThrow("already used")
	expect(mobile("consume", { token: p.token })).toBe("user-1")
})
it("does not replay accepted authentication after losing its reply; a fresh proof reuses the saved credential", async () => {
	const p = proof()
	fixture.loseReply = true
	expect(() => finish(p.response)).toThrow("reply lost")
	const before = registry()
	expect(before).toMatchObject({ nextId: 2, revision: 2 })
	await replaceTransport()
	expect(() => finish(p.response)).toThrow("already used")
	const renewal = proof(p.publicKey, p.keys, false)
	expect(redeem(finish(renewal.response).handoff).device.user).toBe("user-1")
	expect(registry()).toEqual(before)
})
it("applies re-pairing once after a lost reply and never restores the previous credential", async () => {
	const p = proof()
	const first = redeem(finish(p.response).handoff)
	const oldToken = registry().devices[0].token
	vi.spyOn(Date, "now").mockReturnValue(registry().devices[0].last_seen + 1000)
	const repair = proof(p.publicKey, p.keys)
	fixture.loseReply = true
	expect(() => finish(repair.response)).toThrow("reply lost")
	const updated = registry()
	expect(updated).toMatchObject({ nextId: 2, revision: 4 })
	expect(updated.devices[0].token).not.toBe(oldToken)
	await replaceTransport()
	expect(mobile("verify", { cookie: first.cookie })).toBeNull()
	const renewed = redeem(finish(proof(p.publicKey, p.keys, false).response).handoff)
	expect(mobile("verify", { cookie: renewed.cookie })).toMatchObject({ user: "user-1" })
	expect(registry()).toEqual(updated)
})
it("retains a failed publication and preserves newer challenges when native background recovery succeeds", async () => {
	const p = proof(),
		shared = join(root, "shared")
	chmodSync(shared, 0o500)
	let fresh: ReturnType<typeof proof>
	try {
		expect(() => finish(p.response)).toThrow()
		fresh = proof()
	} finally {
		chmodSync(shared, 0o700)
	}
	await vi.waitFor(() => expect(call("findDeviceByPubkey", { pubkey: p.publicKey })).toMatchObject({ id: 1 }))
	expect(() => finish(p.response)).toThrow("already used")
	expect(mobile("consume", { token: p.token })).toBeNull()
	expect(redeem(finish(fresh.response).handoff).device.id).toBe(2)
	expect(registry().nextId).toBe(3)
})
it("settles an earlier retained publication before later credentials without restoring consumed proofs", async () => {
	const first = proof(),
		shared = join(root, "shared")
	chmodSync(shared, 0o500)
	try {
		expect(() => finish(first.response)).toThrow()
	} finally {
		chmodSync(shared, 0o700)
	}
	const second = proof()
	expect(redeem(finish(second.response).handoff).device.id).toBe(2)
	expect(() => finish(second.response)).toThrow("already used")
	await vi.waitFor(() => expect(registry()).toMatchObject({ nextId: 3, revision: 4 }))
})
it("keeps a consumed handoff consumed after transport recovery without revising its committed registry", async () => {
	// Post-rename flush failure is tested at the actual Go publication owner by
	// TestOwnerFlushRetryDoesNotRestoreConsumedHandoff and the store fault fixture.
	const p = proof(),
		result = finish(p.response),
		session = redeem(result.handoff)
	const before = registry()
	await replaceTransport()
	expect(() => redeem(result.handoff)).toThrow("already used")
	expect(mobile("verifyBinding", { cookie: session.cookie })).toMatchObject({
		binding: call<{ binding: string }>("deviceBinding", { id: 1 }).binding,
	})
	expect(registry()).toEqual(before)
})
it("preserves unavailable credentials and consumes a proof before QR authorization", () => {
	const p = proof(),
		path = join(root, "shared/paired-devices.json")
	call("listDevices")
	const bytes = readFileSync(path, "utf8")
	renameSync(path, path + ".held")
	expect(() => finish(p.response)).toThrow("restore")
	expect(mobile("consume", { token: p.token })).toBe("user-1")
	expect(() => finish(p.response)).toThrow("already used")
	renameSync(path + ".held", path)
	expect(readFileSync(path, "utf8")).toBe(bytes)
	expect(call("listDevices")).toEqual([])
})
it("isolates malformed device storage without recreating credentials or blocking pure challenges", () => {
	const p = proof(),
		path = join(root, "shared/paired-devices.json")
	call("listDevices")
	const bytes = readFileSync(path, "utf8")
	writeFileSync(path, "damaged")
	expect(() => finish(p.response)).toThrow("restore")
	expect(proof().response.id).toBeTruthy()
	expect(readFileSync(path, "utf8")).toBe("damaged")
	writeFileSync(path, bytes)
	expect(redeem(finish(proof().response).handoff).device.user).toBe("user-1")
})
it("drops temporary grants on real auth-owner restart while retaining signed sessions and saved revocations", async () => {
	const p = proof(),
		session = redeem(finish(p.response).handoff)
	const pending = proof()
	const pendingHandoff = finish(proof(p.publicKey, p.keys, false).response).handoff
	const pid = fixture.owner!.pid
	await fixture.owner!.restart()
	expect(fixture.owner!.pid).not.toBe(pid)
	expect(mobile("verify", { cookie: session.cookie })).toMatchObject({ user: "user-1" })
	expect(mobile("consume", { token: pending.token })).toBeNull()
	expect(() => finish(pending.response)).toThrow("already used")
	expect(() => redeem(pendingHandoff)).toThrow("already used")
	mobile("logout", { cookie: session.cookie })
	await fixture.owner!.restart()
	expect(mobile("verify", { cookie: session.cookie })).toBeNull()
})

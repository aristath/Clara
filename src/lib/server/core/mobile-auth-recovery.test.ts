import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { generateKeyPairSync, sign } from "node:crypto"
import { execFileSync } from "node:child_process"
import { mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs"
import { join, resolve } from "node:path"
import { tmpdir } from "node:os"

const fault = vi.hoisted(() => ({ mode: "", remaining: 0, publications: [] as string[] }))
vi.mock("./go-engine.ts", async (original) => {
	const actual = await original<typeof import("./go-engine.ts")>()
	return {
		...actual,
		createGoQuery: (...args: Parameters<typeof actual.createGoQuery>) => {
			const query = actual.createGoQuery(...args)
			const wrapped = <T>(input: Record<string, unknown>): T => {
				if (input.op === "publish") fault.publications.push(JSON.stringify(input.plan))
				if (
					fault.remaining &&
					(input.op === "publish" || (fault.mode === "calculate" && input.command === "finish"))
				) {
					fault.remaining--
					if (fault.mode === "pre") return { error: "disk unavailable", retryable: true } as T
					const result = query<T>(input)
					if (fault.mode === "flush")
						return { ...result, error: "flush unavailable", pending: true, retryable: true }
					killAuth()
					// Observe the real disconnect so the production retry reconnects.
					query<T>(input)
					throw new Error("Killed auth worker unexpectedly returned a reply")
				}
				return query<T>(input)
			}
			return Object.assign(wrapped, { async: query.async })
		},
	}
})
import { authCall, mobileAuthCall } from "./auth-engine"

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
function proof() {
	const keys = generateKeyPairSync("ec", { namedCurve: "prime256v1" })
	const publicKey = keys.publicKey.export({ type: "spki", format: "der" }).toString("base64")
	const { token } = mobile<{ token: string }>("issue", { userId: "user-1" })
	const challenge = mobile<{ id: string; message: string }>("begin", { publicKey, pairingToken: token })
	const response = {
		id: challenge.id,
		signature: sign("sha256", Buffer.from(challenge.message), keys.privateKey).toString("base64"),
	}
	return { keys, publicKey, token, response }
}
const finish = (response: ReturnType<typeof proof>["response"]) => mobile<{ handoff: string }>("finish", response)
const redeem = (handoff: string) =>
	mobile<{ cookie: string; device: { id: number; user: string } }>("redeem", { handoff })
function killAuth() {
	const executable = resolve(".bin/auth")
	const child = execFileSync("ps", ["--ppid", String(process.pid), "-o", "pid=,args="], { encoding: "utf8" })
		.split("\n")
		.find((line) => line.trim().endsWith(executable))
	expect(child, "the actual auth subprocess must exist").toBeDefined()
	process.kill(Number(child!.trim().split(/\s+/)[0]), "SIGKILL")
}
beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "mobile-recovery-"))
	call("secret")
	fault.mode = ""
	fault.remaining = 0
	fault.publications = []
})
afterEach(() => {
	vi.restoreAllMocks()
	rmSync(root, { recursive: true, force: true })
})

it("keeps QR grants, challenges, handoffs and sessions through actual native-worker replacement", () => {
	const p = proof()
	killAuth()
	const first = finish(p.response)
	killAuth()
	const session = redeem(first.handoff)
	killAuth()
	expect(mobile("verify", { cookie: session.cookie })).toMatchObject({ user: "user-1" })
	expect(() => finish(p.response)).toThrow("already used")
	expect(() => redeem(first.handoff)).toThrow("already used")
	expect(mobile("consume", { token: p.token })).toBeNull()
	expect(registry()).toMatchObject({ revision: 2, nextId: 2, devices: [expect.objectContaining({ id: 1 })] })
})

it("retains failed-proof consumption through worker replacement but keeps malformed attempts retryable", () => {
	const p = proof()
	expect(() => finish({ ...p.response, signature: "not-base64!" })).toThrow("Invalid authentication response")
	expect(() => finish({ ...p.response, signature: "AAAA" })).toThrow("signature rejected")
	killAuth()
	expect(() => finish(p.response)).toThrow("already used")
	expect(mobile("consume", { token: p.token })).toBe("user-1")
})

it("retries a lost calculation with its original runtime snapshot and publishes one credential", () => {
	const p = proof()
	fault.mode = "calculate"
	fault.remaining = 1
	const result = finish(p.response)
	expect(redeem(result.handoff).device.user).toBe("user-1")
	expect(registry()).toMatchObject({ revision: 2, nextId: 2 })
	expect(fault.publications).toHaveLength(1)
})

it("reuses the exact plan after a lost publication reply, including re-pairing credentials", () => {
	const p = proof()
	const original = redeem(finish(p.response).handoff)
	const token = registry().devices[0].token
	vi.spyOn(Date, "now").mockReturnValue(registry().devices[0].last_seen + 1000)
	const qr = mobile<{ token: string }>("issue", { userId: "user-1" })
	const c = mobile<{ id: string; message: string }>("begin", { publicKey: p.publicKey, pairingToken: qr.token })
	fault.publications = []
	fault.mode = "lost"
	fault.remaining = 1
	const next = finish({
		id: c.id,
		signature: sign("sha256", Buffer.from(c.message), p.keys.privateKey).toString("base64"),
	})
	expect(fault.publications).toHaveLength(2)
	expect(fault.publications[0]).toBe(fault.publications[1])
	expect(registry().devices[0].token).not.toBe(token)
	expect(registry().revision).toBe(4)
	expect(mobile("verify", { cookie: original.cookie })).toBeNull()
	expect(mobile("verify", { cookie: redeem(next.handoff).cookie })).toMatchObject({ user: "user-1" })
})

it("retains a failed write and preserves newer challenges when background publication succeeds", async () => {
	const p = proof()
	fault.mode = "pre"
	fault.remaining = 1
	expect(() => finish(p.response)).toThrow("disk unavailable")
	const fresh = proof()
	await vi.waitFor(() => expect(call("findDeviceByPubkey", { pubkey: p.publicKey })).toMatchObject({ id: 1 }))
	expect(() => finish(p.response)).toThrow("already used")
	expect(mobile("consume", { token: p.token })).toBeNull()
	expect(redeem(finish(fresh.response).handoff).device.id).toBe(2)
	expect(registry().nextId).toBe(3)
})

it("can flush a retained predecessor before another authentication without restoring consumed grants", async () => {
	const first = proof()
	fault.mode = "pre"
	fault.remaining = 1
	expect(() => finish(first.response)).toThrow("disk unavailable")
	const second = proof()
	const result = finish(second.response)
	expect(redeem(result.handoff).device.id).toBe(2)
	expect(() => finish(second.response)).toThrow("already used")
	await new Promise((resolve) => setTimeout(resolve, 300))
	expect(registry()).toMatchObject({ nextId: 3, revision: 4 })
})

it("does not resurrect a consumed handoff when a successful publication's flush is retried", async () => {
	const p = proof()
	vi.spyOn(console, "warn").mockImplementation(() => undefined)
	fault.mode = "flush"
	fault.remaining = 1
	const result = finish(p.response)
	const session = redeem(result.handoff)
	const before = JSON.stringify(registry())
	await new Promise((resolve) => setTimeout(resolve, 350))
	expect(() => redeem(result.handoff)).toThrow("already used")
	expect(mobile("verifyBinding", { cookie: session.cookie })).toMatchObject({
		binding: call<{ binding: string }>("deviceBinding", { id: 1 }).binding,
	})
	expect(JSON.stringify(registry())).toBe(before)
})

it("preserves credentials during unavailable storage and consumes proof before QR authorization", () => {
	const p = proof()
	const path = join(root, "shared/paired-devices.json")
	// A known record may not be replaced by an empty one during an outage.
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
	const p = proof()
	const path = join(root, "shared/paired-devices.json")
	call("listDevices")
	const bytes = readFileSync(path, "utf8")
	writeFileSync(path, "damaged")
	expect(() => finish(p.response)).toThrow("restore")
	expect(proof().response.id).toBeTruthy()
	expect(readFileSync(path, "utf8")).toBe("damaged")
	writeFileSync(path, bytes)
	expect(redeem(finish(proof().response).handoff).device.user).toBe("user-1")
})

it("discards temporary grants on a full Core-process restart while retaining signed sessions and revocations", () => {
	const engine = new URL("./auth-engine.ts", import.meta.url).href
	const run = <T = unknown>(code: string): T =>
		JSON.parse(
			execFileSync(
				process.execPath,
				[
					"--input-type=module",
					"-e",
					`
import {mobileAuthCall,authCall} from ${JSON.stringify(engine)};
import {generateKeyPairSync,sign} from 'node:crypto';
const root=${JSON.stringify(root)},now=${at};
const m=(command,input={})=>mobileAuthCall(command,input,now,{root});
${code}
`,
				],
				{ encoding: "utf8" },
			),
		) as T
	const first = run<{ cookie: string }>(`
const keys=generateKeyPairSync('ec',{namedCurve:'prime256v1'});
const publicKey=keys.publicKey.export({type:'spki',format:'der'}).toString('base64');
const grant=m('issue',{userId:'user-1'});
const proof=()=>{const c=m('begin',{publicKey,pairingToken:grant.token});return {id:c.id,signature:sign('sha256',Buffer.from(c.message),keys.privateKey).toString('base64')}};
const handoff=m('finish',proof()).handoff;
const cookie=m('redeem',{handoff}).cookie;
const pendingGrant=m('issue',{userId:'user-1'}).token;
const pendingProof=proof();
const renewal=m('begin',{publicKey});
const pendingHandoff=m('finish',{id:renewal.id,signature:sign('sha256',Buffer.from(renewal.message),keys.privateKey).toString('base64')}).handoff;
console.log(JSON.stringify({cookie,pendingGrant,pendingProof,pendingHandoff}));
`)
	const restarted = run(`
const saved=${JSON.stringify(first)};
const attempt=(command,input)=>{try{return m(command,input)}catch(e){return {status:e.status,message:e.message}}};
const result={device:m('verify',{cookie:saved.cookie}),grant:m('consume',{token:saved.pendingGrant}),proof:attempt('finish',saved.pendingProof),handoff:attempt('redeem',{handoff:saved.pendingHandoff})};
m('logout',{cookie:saved.cookie});
console.log(JSON.stringify(result));
`)
	expect(restarted).toMatchObject({
		device: { user: "user-1" },
		grant: null,
		proof: { status: 401 },
		handoff: { status: 401 },
	})
	expect(run(`console.log(JSON.stringify(m('verify',{cookie:${JSON.stringify(first.cookie)}})));`)).toBeNull()
})

import { afterEach, expect, it, vi } from "vitest"
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { tmpdir } from "node:os"

let root: string
async function harness() {
	root = mkdtempSync(join(tmpdir(), "clara-identity-recovery-"))
	vi.resetModules()
	vi.doMock("./paths.ts", () => ({
		CLARA_DIR: root,
		SHARED_DIR: join(root, "shared"),
		USERS_DIR: join(root, "users"),
		CLARA_SCOPE_ID: "clara",
	}))
	vi.spyOn(console, "warn").mockImplementation(() => undefined)
	return {
		identity: await import("./identity-test-support"),
		client: await import("./domain-client"),
		GoTransportError: (await import("./go-engine")).GoTransportError,
	}
}

afterEach(() => {
	vi.restoreAllMocks()
	vi.doUnmock("./paths.ts")
	vi.resetModules()
	if (root) rmSync(root, { recursive: true, force: true })
})

it.each(["before preparation", "after preparation", "before publication", "after publication"])(
	"recovers reply loss %s without allocating another revision",
	async (phase) => {
		const { identity, client, GoTransportError } = await harness()
		const original = client.domainTransport.async
		let lost = false
		vi.spyOn(client.domainTransport, "async").mockImplementation(
			async <T>(request: Record<string, unknown>): Promise<T> => {
				if (
					!lost &&
					request.domain === "identity" &&
					request.op === (phase.includes("preparation") ? "mutate" : "publish")
				) {
					lost = true
					if (phase.startsWith("after")) await original(request)
					throw new GoTransportError("Reply lost at the native owner boundary")
				}
				return original<T>(request)
			},
		)
		const saved = await identity.saveIdentity("user", "retained text", 0)
		expect(lost).toBe(true)
		expect(saved.version).toBe(1)
		expect(identity.readIdentity("user")).toEqual(saved)
		expect(identity.listIdentityVersions("user")).toHaveLength(1)
		expect((await identity.saveIdentity("user", "newer text", 1)).version).toBe(2)
	},
)

it.skipIf(process.getuid?.() === 0)(
	"keeps healthy profiles and login seeding usable while a write awaits permission repair",
	async () => {
		const { identity, client } = await harness()
		await identity.seedSoul("user-1")
		await identity.saveIdentity("user", "original", 0)
		const path = identity.identityDirectory("user")
		const original = client.domainTransport.async
		let waiting = false
		vi.spyOn(client.domainTransport, "async").mockImplementation(
			async <T>(request: Record<string, unknown>): Promise<T> => {
				const reply = await original<T>(request)
				if (request.op === "publish" && (reply as { retryable?: boolean }).retryable) waiting = true
				return reply
			},
		)
		chmodSync(path, 0o500)
		const save = identity.saveIdentity("user", "retained", 1)
		let seed: Promise<void> | undefined
		try {
			await vi.waitFor(() => expect(waiting).toBe(true))
			const deferred = vi.fn()
			seed = identity.seedSoul("user-1", deferred)
			await vi.waitFor(() => expect(deferred).toHaveBeenCalledOnce())
			expect(identity.getIdentity("user")).toBe("original")
			expect((await identity.saveIdentity("user", "healthy", 0, "user-2")).version).toBe(1)
		} finally {
			chmodSync(path, 0o700)
			await save
			await seed
		}
		expect(identity.getIdentity("user")).toBe("retained")
		expect(identity.listIdentityVersions("soul")).toHaveLength(1)
	},
)

it("keeps its original directory through replacement and resumes after repair", async () => {
	const { identity, client } = await harness()
	await identity.saveIdentity("user", "original", 0)
	const path = identity.identityDirectory("user"),
		held = path + "-held",
		foreign = path + "-foreign"
	const original = client.domainTransport.async
	let moved = false,
		repaired = false
	vi.spyOn(client.domainTransport, "async").mockImplementation(
		async <T>(request: Record<string, unknown>): Promise<T> => {
			if (request.op === "publish" && request.user === "user-1" && !moved) {
				moved = true
				renameSync(path, held)
				mkdirSync(path)
				writeFileSync(join(path, "keep"), "foreign data")
			}
			const reply = await original<T>(request)
			if (request.user === "user-1" && (reply as { retryable?: boolean }).retryable && moved && !repaired) {
				repaired = true
				expect(readFileSync(join(path, "keep"), "utf8")).toBe("foreign data")
				expect((await identity.saveIdentity("user", "healthy", 0, "user-2")).version).toBe(1)
				renameSync(path, foreign)
				renameSync(held, path)
			}
			return reply
		},
	)
	expect((await identity.saveIdentity("user", "retained", 1)).version).toBe(2)
	expect(repaired).toBe(true)
	expect(readFileSync(join(foreign, "keep"), "utf8")).toBe("foreign data")
	expect(identity.listIdentityVersions("user")).toHaveLength(2)
})

it.skipIf(process.getuid?.() === 0).each(["user", "soul"] as const)(
	"waits for its unreadable %s receipt after a lost publication reply",
	async (target) => {
		const { identity, client, GoTransportError } = await harness()
		const original = client.domainTransport.async
		let hidden = false,
			repaired = false
		let path = ""
		vi.spyOn(client.domainTransport, "async").mockImplementation(
			async <T>(request: Record<string, unknown>): Promise<T> => {
				const reply = await original<T>(request)
				if (request.op === "publish" && !hidden) {
					hidden = true
					path = join(
						identity.identityDirectory(target),
						target === "soul" ? "000001/SOUL-CORE.md" : "000001.md",
					)
					chmodSync(path, 0)
					throw new GoTransportError("Published revision reply lost")
				}
				if (hidden && !repaired && (reply as { retryable?: boolean }).retryable) {
					repaired = true
					chmodSync(path, 0o600)
				}
				return reply
			},
		)
		try {
			const saved = await identity.saveIdentity(target, "retained", 0)
			expect(saved.version).toBe(1)
			expect(repaired).toBe(true)
			expect(identity.listIdentityVersions(target)).toHaveLength(1)
		} finally {
			if (path) chmodSync(path, 0o600)
		}
	},
)

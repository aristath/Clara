import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { PlaybookFiles } from "./files"
import { PlaybookStorageError, queuePath, runPath, stepPath } from "./records"
import { buildPlaybookFileStore } from "./store"

let temporary: string
let root: string
let files: PlaybookFiles
let store: ReturnType<typeof buildPlaybookFileStore>
beforeEach(() => {
	temporary = mkdtempSync(join(tmpdir(), "clara-reference-recovery-"))
	root = join(temporary, "runtime")
	files = new PlaybookFiles(root)
	store = buildPlaybookFileStore(files)
})
afterEach(() => {
	files.close()
	rmSync(temporary, { recursive: true, force: true })
})

it.each(["queue", "run", "step", "root", "replacement"])(
	"keeps cleanup unavailable across worker death and %s disappearance, then recovers after restoration",
	async (kind) => {
		const input = { scheduleId: "manual", playbookId: "protected-asset", runAsUserId: "user-1" }
		store.enqueueWorkItem({ ...input, id: "work" }, 1)
		store.enqueueWorkItem({ ...input, id: "healthy" }, 2)
		store.createPlaybookRun({ ...input, id: "run", mode: "manual", status: "running" }, 3)
		store.upsertPlaybookRunStep(
			{
				runId: "run",
				stepId: "generate",
				stepType: "tool",
				status: "running",
				idempotencyKey: "protected-backend",
			},
			4,
		)
		// No reference query has run yet: acknowledged writes must retain the guard.
		const { pid } = JSON.parse(readFileSync(join(root, "writer.json"), "utf8")) as { pid: number }
		const source =
			kind === "queue"
				? join(root, queuePath("work"))
				: kind === "run"
					? join(root, runPath("run"))
					: kind === "step"
						? join(root, stepPath("run", "generate"))
						: root
		const parked = join(temporary, "parked")
		renameSync(source, parked)
		if (kind === "replacement") mkdirSync(root)
		try {
			process.kill(pid, "SIGKILL")
			await vi.waitFor(
				() =>
					expect(() => files.query("pendingReferences")).toThrow(
						/reference source is unavailable|File record unavailable/,
					),
				{ timeout: 5000, interval: 25 },
			)
			if (!["root", "replacement"].includes(kind)) expect(store.getWorkItem("healthy")?.id).toBe("healthy")
			if (kind === "replacement") expect(readdirSync(root)).toEqual([])
		} finally {
			if (kind === "replacement") rmSync(root, { recursive: true })
			renameSync(parked, source)
		}
		const refs = JSON.stringify(files.query("pendingReferences"))
		expect(refs).toContain("protected-asset")
		expect(refs).toContain("protected-backend")
	},
)

it("keeps an unused missing store empty without creating it", () => {
	expect(files.query("pendingReferences")).toEqual([])
	expect(files.query("pendingReferences")).toEqual([])
	expect(readdirSync(temporary)).toEqual([])
})

it("blocks duplicate admission after worker death until a missing known queue item returns", async () => {
	const input = {
		id: "original",
		scheduleId: "manual",
		playbookId: "p",
		runAsUserId: "user-1",
		dedupeKey: "same-request",
	}
	store.enqueueWorkItem(input, 1)
	store.enqueueWorkItem({ ...input, id: "healthy", dedupeKey: "healthy" }, 2)
	const { pid } = JSON.parse(readFileSync(join(root, "writer.json"), "utf8")) as { pid: number }
	const source = join(root, queuePath("original")),
		parked = join(temporary, "parked")
	renameSync(source, parked)
	try {
		process.kill(pid, "SIGKILL")
		await vi.waitFor(() => expect(() => files.ensure()).not.toThrow(), { timeout: 5000, interval: 25 })
		expect(() => store.enqueueWorkItem({ ...input, id: "duplicate" }, 3)).toThrow(/identities are unavailable/)
		expect(store.getWorkItem("healthy")?.id).toBe("healthy")
		expect(() => store.getWorkItem("original")).toThrow()
		expect(store.claimNextWorkItem(4)?.id).toBe("healthy")
	} finally {
		renameSync(parked, source)
	}
	// The worker retries after three seconds, outside caller transactions. Repeated
	// admission probes can otherwise occupy that boundary and defer the retry.
	await new Promise((resolve) => setTimeout(resolve, 3500))
	await vi.waitFor(() => expect(store.enqueueWorkItem({ ...input, id: "duplicate" }, 5).id).toBe("original"), {
		timeout: 1500,
		interval: 50,
	})
	expect(store.listWorkItems().map((item) => item.id)).toEqual(["original", "healthy"])
}, 10000)

it.skipIf(process.getuid?.() === 0)(
	"isolates unreadable retention from healthy work and reports retention errors as retryable storage",
	() => {
		store.enqueueWorkItem({ id: "healthy", scheduleId: "manual", playbookId: "p", runAsUserId: "user-1" }, 1)
		files.close()
		const expired = join(root, "expired")
		mkdirSync(expired)
		chmodSync(expired, 0)
		try {
			expect(store.listWorkItems().map((item) => item.id)).toEqual(["healthy"])
			expect(
				store.enqueueWorkItem({ id: "next", scheduleId: "manual", playbookId: "p", runAsUserId: "user-1" }, 2).id,
			).toBe("next")
			expect(files.query<unknown[]>("pendingReferences")).toHaveLength(2)
			expect(() => files.call("prune", [[], Date.now()])).toThrow(PlaybookStorageError)
		} finally {
			chmodSync(expired, 0o700)
		}
		expect(() => files.call("prune", [[], Date.now()])).not.toThrow()
	},
)

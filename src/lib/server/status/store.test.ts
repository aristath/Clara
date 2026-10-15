import * as fs from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, expect, it, vi } from "vitest"

vi.mock("node:fs", async (original) => {
	const actual = await original<typeof import("node:fs")>()
	return { ...actual, renameSync: vi.fn(actual.renameSync), fsyncSync: vi.fn(actual.fsyncSync) }
})
let root: string
beforeEach(async () => {
	vi.resetModules()
	root = fs.mkdtempSync(join(tmpdir(), "clara-status-"))
	const actual = await vi.importActual<typeof import("node:fs")>("node:fs")
	vi.mocked(fs.renameSync).mockImplementation(actual.renameSync)
	vi.mocked(fs.fsyncSync).mockImplementation(actual.fsyncSync)
	vi.doMock("../core/paths", async (original) => ({
		...(await original<typeof import("../core/paths")>()),
		CLARA_DIR: root,
	}))
})
afterEach(() => {
	vi.restoreAllMocks()
	vi.doUnmock("../core/paths")
	fs.rmSync(root, { recursive: true, force: true })
})
const path = () => join(root, "shared/status.json")

it("starts empty without SQLite, persists Unicode privately and shares status across users and restarts", async () => {
	fs.writeFileSync(join(root, "app.sqlite"), "not a database")
	const store = await import("./store")
	const { runWithUserContext } = await import("../core/users")
	expect(store.readClaraStatus()).toEqual({ text: "", updatedAt: 0 })
	const status = runWithUserContext("alice", () => store.setClaraStatus("  ☀️ Curious!  ", 10))
	expect(status).toEqual({ text: "☀️ Curious!", updatedAt: 10 })
	expect(runWithUserContext("bob", () => store.readClaraStatus())).toEqual(status)
	for (const file of [path(), path() + ".bak"]) expect(fs.statSync(file).mode & 0o777).toBe(0o600)
	expect(fs.statSync(join(root, "shared")).mode & 0o777).toBe(0o700)
	expect(() => store.setClaraStatus(" \n ")).toThrow("status text is required")
	vi.resetModules()
	expect((await import("./store")).readClaraStatus()).toEqual(status)
	expect(fs.readFileSync(join(root, "app.sqlite"), "utf8")).toBe("not a database")
})

it("publishes global activity and status sync only after publication", async () => {
	const store = await import("./store")
	const activity = await import("../observability/activity")
	const signal = await import("../sync/change-signal")
	const events: unknown[] = [],
		signals: unknown[] = []
	const off = activity.subscribeActivity((event) => events.push(event))
	const offSync = signal.subscribeSyncAvailable((event) => signals.push(event))
	store.setClaraStatus("Saved", 1)
	await Promise.resolve()
	expect(events).toMatchObject([{ type: "status.updated", event: { status: { text: "Saved", updatedAt: 1 } } }])
	expect(signals).toMatchObject([{ userId: null, entities: ["status"] }])
	events.length = 0
	signals.length = 0
	vi.mocked(fs.fsyncSync).mockImplementationOnce(() => {
		throw new Error("Disk unavailable")
	})
	expect(() => store.setClaraStatus("Unpublished", 2)).toThrow("Disk unavailable")
	await Promise.resolve()
	expect(events).toEqual([])
	expect(signals).toEqual([])
	expect(store.readClaraStatus().text).toBe("Saved")
	off()
	offSync()
})

it("announces externally edited records once on reads, without assigning a phone origin", async () => {
	const store = await import("./store")
	const signal = await import("../sync/change-signal")
	store.setClaraStatus("First", 1)
	await Promise.resolve()
	const signals: unknown[] = []
	const off = signal.subscribeSyncAvailable((event) => signals.push(event))
	const external = { text: "External edit", updatedAt: 2 }
	fs.writeFileSync(path(), JSON.stringify(external))
	signal.runWithSyncMutationOrigin("phone", () => expect(store.readClaraStatus()).toEqual(external))
	store.readClaraStatus()
	await Promise.resolve()
	expect(signals).toMatchObject([{ userId: null, entities: ["status"], origin: null }])
	off()
})

it.each(["initial backup", "replacement"])(
	"announces applied status when saving fails after %s publication",
	async (condition) => {
		const store = await import("./store")
		const { StatusPublishedError } = await import("./record")
		const activity = await import("../observability/activity")
		if (condition === "replacement") store.setClaraStatus("Previous", 1)
		const events: unknown[] = []
		const off = activity.subscribeActivity((event) => events.push(event))
		const actual = await vi.importActual<typeof import("node:fs")>("node:fs")
		let directories = 0
		vi.mocked(fs.fsyncSync).mockImplementation((fd) => {
			if (actual.fstatSync(fd).isDirectory() && ++directories === (condition === "replacement" ? 2 : 1))
				throw new Error("Directory flush failed")
			actual.fsyncSync(fd)
		})
		expect(() => store.setClaraStatus("Applied", 2)).toThrow(StatusPublishedError)
		expect(store.readClaraStatus()).toEqual({ text: "Applied", updatedAt: 2 })
		expect(events).toHaveLength(1)
		vi.mocked(fs.fsyncSync).mockImplementation(actual.fsyncSync)
		store.setClaraStatus("Retried", 3)
		expect(store.readClaraStatus().text).toBe("Retried")
		off()
	},
)

it("retains last-good status, preserves damaged bytes, repairs on an explicit save and recovers from backup after restart", async () => {
	let store = await import("./store")
	store.setClaraStatus("Previous", 1)
	store.setClaraStatus("Latest", 2)
	const warning = vi.spyOn(console, "warn").mockImplementation(() => undefined)
	fs.writeFileSync(path(), "damaged private text")
	expect(store.readClaraStatus().text).toBe("Latest")
	expect(fs.readFileSync(path(), "utf8")).toBe("damaged private text")
	store.setClaraStatus("Repaired", 3)
	const archive = fs.readdirSync(join(root, "shared")).find((name) => name.endsWith(".damaged"))!
	expect(fs.readFileSync(join(root, "shared", archive), "utf8")).toBe("damaged private text")
	fs.unlinkSync(path())
	vi.resetModules()
	store = await import("./store")
	expect(store.readClaraStatus()).toEqual({ text: "Latest", updatedAt: 2 })
	expect(warning.mock.calls.flat().join(" ")).not.toContain("private text")
})

it("keeps unrelated reads working when both copies are broken and refuses to discard unrecoverable records", async () => {
	fs.mkdirSync(join(root, "shared"))
	fs.writeFileSync(path(), "broken primary")
	fs.writeFileSync(path() + ".bak", "broken backup")
	vi.spyOn(console, "warn").mockImplementation(() => undefined)
	const store = await import("./store")
	expect(store.readClaraStatus()).toEqual({ text: "", updatedAt: 0 })
	expect(() => store.setClaraStatus("Replacement")).toThrow("No readable saved status")
	expect(fs.readFileSync(path(), "utf8")).toBe("broken primary")
	fs.writeFileSync(path(), JSON.stringify({ text: "Repaired externally", updatedAt: 5 }))
	expect(store.readClaraStatus().text).toBe("Repaired externally")
	store.setClaraStatus("Working again", 6)
	expect(store.readClaraStatus().text).toBe("Working again")
})

it("does not follow symlinked status files or directories", async () => {
	const outside = join(root, "outside.json")
	fs.writeFileSync(outside, JSON.stringify({ text: "Outside", updatedAt: 1 }))
	fs.mkdirSync(join(root, "shared"))
	fs.symlinkSync(outside, path())
	vi.spyOn(console, "warn").mockImplementation(() => undefined)
	const store = await import("./store")
	expect(store.readClaraStatus().text).toBe("")
	expect(() => store.setClaraStatus("Overwrite")).toThrow()
	expect(JSON.parse(fs.readFileSync(outside, "utf8"))).toEqual({ text: "Outside", updatedAt: 1 })
})

it("keeps the status API and tool contracts and exposes file updates through phone synchronization", async () => {
	const { GET, POST } = await import("../../../server/routes/api/status/route")
	const { statusTools } = await import("../tools/status")
	const { computeUserSync } = await import("../sync/changelog")
	const response = await POST({
		request: new Request("http://test/api/status", {
			method: "POST",
			body: JSON.stringify({ text: " API status " }),
		}),
	} as Parameters<typeof POST>[0])
	expect(await response.json()).toMatchObject({ ok: true, status: { text: "API status" } })
	const set = statusTools.find((tool) => tool.name === "set_status")!
	expect(await set.execute({ text: " Tool status " })).toMatchObject({
		ok: true,
		data: { status: { text: "Tool status" } },
	})
	const current = (await GET().json()) as { status: { text: string; updatedAt: number } }
	const sync = await computeUserSync({})
	expect(sync.entities.status).toMatchObject({
		snapshot: [{ id: "status", text: "Tool status", updated_at: current.status.updatedAt }],
	})
	await expect(
		POST({
			request: new Request("http://test/api/status", { method: "POST", body: JSON.stringify({ text: 1 }) }),
		} as Parameters<typeof POST>[0]),
	).rejects.toMatchObject({ status: 400 })
}, 15000)

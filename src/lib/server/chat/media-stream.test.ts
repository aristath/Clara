import { afterEach, expect, it, vi } from "vitest"
import { existsSync, readdirSync, readFileSync, statSync, rmSync } from "node:fs"
import { join } from "node:path"
import { userDataDir, runWithUserContext } from "../core/users"
import { mediaUpload } from "./media-engine"
import type { Asset } from "../../../../apps/clara-ui/src/browser/index.js"
import { restartTestCoreOwner } from "../../../server/test-core-owner"
import { domainObservations } from "../core/domain-client"

const users: string[] = []
function fixture() {
	const user = `stream-${users.length}`
	users.push(user)
	return { user, directory: join(userDataDir(user), "assets") }
}
afterEach(() => {
	for (const user of users) rmSync(userDataDir(user), { recursive: true, force: true })
})

it("opens the native destination before asking for upload bytes", async () => {
	const { user, directory } = fixture()
	let read = false
	function* source() {
		expect(domainObservations().active).toContainEqual(expect.objectContaining({ domain: "media", op: "upload" }))
		expect(existsSync(join(directory, "ready.txt"))).toBe(true)
		read = true
		yield Buffer.from("streamed")
	}
	const asset = await runWithUserContext(user, () =>
		mediaUpload<Asset>(
			{
				directory,
				now: 123,
				options: { id: "ready", filename: "ready.txt", mimeType: "text/plain", stream: true },
			},
			source(),
		),
	)
	expect(read).toBe(true)
	expect(asset).toMatchObject({ id: "ready", sizeBytes: 8, url: "/api/assets/ready" })
	expect(domainObservations().active).not.toContainEqual(expect.objectContaining({ domain: "media", op: "upload" }))
})

it("does not consume a source when the destination is rejected", async () => {
	const { user, directory } = fixture()
	let read = false
	function* source() {
		read = true
		yield Buffer.from("private")
	}
	await expect(
		runWithUserContext(user, () =>
			mediaUpload(
				{ directory, now: 123, options: { id: "../bad", filename: "bad.txt", mimeType: "text/plain" } },
				source(),
			),
		),
	).rejects.toThrow("Invalid asset ID")
	expect(read).toBe(false)
})

it("preserves input failure and removes incomplete native publications", async () => {
	const { user, directory } = fixture()
	const failure = new Error("Source stream failed")
	let closed = false
	function* source() {
		try {
			yield Buffer.from("partial")
			throw failure
		} finally {
			closed = true
		}
	}
	await expect(
		runWithUserContext(user, () =>
			mediaUpload(
				{
					directory,
					now: 123,
					options: { id: "partial", filename: "partial.txt", mimeType: "text/plain", stream: true },
				},
				source(),
			),
		),
	).rejects.toBe(failure)
	expect(closed).toBe(true)
	expect(domainObservations().active).not.toContainEqual(expect.objectContaining({ domain: "media", op: "upload" }))
	await vi.waitFor(() => expect(readdirSync(directory)).toEqual([]))
})

it("resumes retained bytes after the actual Core is killed during an upload", async () => {
	const { user, directory } = fixture()
	const data = Buffer.alloc(120000, "x")
	const options = { id: "interrupted", filename: "output.txt", mimeType: "text/plain", buffer: true, recover: true }
	let release!: () => void
	const gate = new Promise<void>((resolve) => {
		release = resolve
	})
	let produced = 0
	async function* source() {
		produced++
		yield data.subarray(0, 45001)
		await gate
		yield data.subarray(45001)
	}
	const pending = runWithUserContext(user, () => mediaUpload({ directory, now: 123, options }, source()))
	const rejected = expect(pending).rejects.toMatchObject({ recoverable: true })
	try {
		await vi.waitFor(() => expect(statSync(join(directory, "interrupted.txt")).size).toBe(45001))
		await restartTestCoreOwner()
		release()
		await rejected
		expect(existsSync(join(directory, "interrupted.meta.json"))).toBe(false)
		const recovered = await runWithUserContext(user, () =>
			mediaUpload<Asset>({ directory, now: 123, options }, [data]),
		)
		expect(recovered).toMatchObject({ id: "interrupted", sizeBytes: data.length })
		expect(readFileSync(join(directory, "interrupted.txt"))).toEqual(data)
		expect(produced).toBe(1)
	} finally {
		release()
		await pending.catch(() => undefined)
	}
})

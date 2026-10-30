import { afterEach, expect, it, vi } from "vitest"
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs"
import { join } from "node:path"
import { tmpdir } from "node:os"
const fixture = vi.hoisted(() => ({ root: "" }))
vi.mock("../core/app-root.ts", () => ({ appRoot: () => fixture.root }))
import { mediaUpload } from "./media-engine"

afterEach(() => {
	if (fixture.root) rmSync(fixture.root, { recursive: true, force: true })
})

it("reports a mid-transfer storage failure without waiting for another input chunk", async () => {
	fixture.root = mkdtempSync(join(tmpdir(), "clara-media-failure-"))
	mkdirSync(join(fixture.root, ".bin"))
	writeFileSync(
		join(fixture.root, ".bin/media"),
		`#!${process.execPath}
process.stdin.once("data",()=>{
 process.stdout.write('{"ready":true}\\n')
 process.stdin.once("data",()=>{
  process.stdout.write('{"error":"no space left on device","errno":-28}\\n',()=>process.exit(0))
 })
})
`,
		{ mode: 0o700 },
	)
	let release!: () => void
	const resumed = new Promise<void>((resolve) => {
		release = resolve
	})
	let returned = false
	async function* source() {
		try {
			yield Buffer.alloc(8192)
			await resumed
			yield Buffer.from("later")
		} finally {
			returned = true
		}
	}
	try {
		await expect(mediaUpload({}, source())).rejects.toMatchObject({
			code: "ENOSPC",
			message: "no space left on device",
		})
	} finally {
		release()
	}
	await vi.waitFor(() => expect(returned).toBe(true))
})

import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { expect, it } from "vitest"
import { createGoQuery, GoTransportError } from "./go-engine"

for (const asynchronous of [false, true]) {
	it(`classifies a missing executable and recovers after repair (${asynchronous ? "async" : "sync"})`, async () => {
		const root = mkdtempSync(join(tmpdir(), "clara-go-transport-"))
		let executable = join(root, "missing")
		const query = createGoQuery(
			() => executable,
			() => resolve("scripts/go-store-worker.mjs"),
		)
		const request = { op: "mime-type", path: "photo.png" }
		try {
			let failure: unknown
			try {
				if (asynchronous) await query.async(request)
				else query(request)
			} catch (error) {
				failure = error
			}
			expect(failure).toBeInstanceOf(GoTransportError)
			expect((failure as GoTransportError).recoverable).toBe(false)
			executable = resolve(".bin/workspace-files")
			expect(asynchronous ? await query.async(request) : query(request)).toBe("image/png")
		} finally {
			rmSync(root, { recursive: true, force: true })
		}
	})
}

it.each([
	["process.kill(process.pid,'SIGKILL')", true],
	["process.exit(7)", false],
	["process.stdout.write('{}\\n')", false],
] as const)("classifies native failure %s without changing the next request", (fault, recoverable) => {
	const root = mkdtempSync(join(tmpdir(), "clara-go-failure-"))
	let executable = join(root, "worker")
	writeFileSync(executable, `#!${process.execPath}\nprocess.stdin.once('data',()=>{${fault}})\n`)
	chmodSync(executable, 0o755)
	const query = createGoQuery(
		() => executable,
		() => resolve("scripts/go-store-worker.mjs"),
	)
	try {
		let failure: unknown
		try {
			query({ op: "mime-type", path: "image.jpg" })
		} catch (error) {
			failure = error
		}
		expect(failure).toBeInstanceOf(GoTransportError)
		expect((failure as GoTransportError).recoverable).toBe(recoverable)
		executable = resolve(".bin/workspace-files")
		expect(query({ op: "mime-type", path: "image.jpg" })).toBe("image/jpeg")
	} finally {
		rmSync(root, { recursive: true, force: true })
	}
})

import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { expect, it } from "vitest"
import { createGoQuery, GoTransportError } from "./go-engine"

it.each(["missing", "process.exit(7)", 'throw new Error("I/O worker crashed")'])(
	"recovers after repairing a transport script: %s",
	(fault) => {
		const root = mkdtempSync(join(tmpdir(), "clara-go-script-"))
		const script = join(root, "worker.mjs")
		const executable = workingWorker(root)
		if (fault !== "missing")
			writeFileSync(
				script,
				`import {workerData} from "node:worker_threads";workerData.port.on("message",()=>{${fault}})`,
			)
		const query = createGoQuery(
			() => executable,
			() => script,
		)
		try {
			expect(() => query({ value: "original" })).toThrow(/Cannot find module|exited \(7\)|I\/O worker crashed/)
			// A repaired transport starts fresh; it does not replay the failed request.
			const worker = readFileSync(resolve("scripts/go-store-worker.mjs"), "utf8")
			writeFileSync(script, worker)
			expect(query({ value: "next" })).toEqual({ value: "next" })
		} finally {
			rmSync(root, { recursive: true, force: true })
		}
	},
)

function workingWorker(root: string) {
	const path = join(root, "working")
	writeFileSync(
		path,
		`#!${process.execPath}\nrequire('node:readline').createInterface({input:process.stdin}).on('line',line=>{const {id,request}=JSON.parse(line);process.stdout.write(JSON.stringify({id,reply:{value:request}})+'\\n')})\n`,
	)
	chmodSync(path, 0o755)
	return path
}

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
			executable = workingWorker(root)
			expect(asynchronous ? await query.async(request) : query(request)).toEqual(request)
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
		executable = workingWorker(root)
		expect(query({ op: "mime-type", path: "image.jpg" })).toEqual({ op: "mime-type", path: "image.jpg" })
	} finally {
		rmSync(root, { recursive: true, force: true })
	}
})

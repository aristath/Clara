import runtime from "../core/runtime-config"
const originalBinary = runtime.himalayaBinary
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { tmpdir } from "node:os"
import {
	runHimalaya,
	himalayaProcessStatus,
	himalayaProcessInput,
	himalayaProcessCancel,
	shutdownHimalaya,
} from "./himalaya"

const state = vi.hoisted(() => ({ root: "", user: "user-1" }))
vi.mock("../core/users", () => ({ userDataDir: () => join(state.root, state.user), currentUserId: () => state.user }))
beforeEach(() => {
	state.root = mkdtempSync(join(tmpdir(), "clara-himalaya-test-"))
	state.user = "user-1"
	const binary = join(state.root, "himalaya")
	writeFileSync(
		binary,
		`#!/usr/bin/env node
const args = process.argv.slice(2);
if (args[0] === "wait") { setInterval(() => {}, 1000); }
else if (args[0] === "unicode") { const bytes=Buffer.from(JSON.stringify({text:"Καλημέρα"})); const split=bytes.indexOf(Buffer.from("Κ"))+1;process.stdout.write(bytes.subarray(0,split));setTimeout(() => process.stdout.write(bytes.subarray(split)),25); }
else if (args[0] === "large") { process.stdout.write("x".repeat(200000)); }
else if (args[0] === "partial") { console.log(JSON.stringify({error: "Message sent, but saving a copy to Sent failed"})); process.exitCode = 1; }
else { let input=[]; process.stdin.on("data", x => input.push(x)); process.stdin.on("end", () => console.log(JSON.stringify({args, input: Buffer.concat(input).toString("base64")}))); }
`,
	)
	chmodSync(binary, 0o700)
	runtime.himalayaBinary = binary
})
afterEach(async () => {
	await shutdownHimalaya()
	runtime.himalayaBinary = originalBinary
	vi.unstubAllEnvs()
	rmSync(state.root, { recursive: true, force: true })
})

describe("Himalaya process transport", () => {
	it("passes exact argv and binary stdin without shell interpretation", async () => {
		const payload = Buffer.from([0, 255, 10, 13, 65])
		const result = await runHimalaya(["compose", "--body=$(touch /tmp/never-himalaya-shell)"], {
			stdin_base64: payload.toString("base64"),
		})
		expect(result.ok).toBe(true)
		expect(result.data?.output).toEqual({
			args: ["compose", "--body=$(touch /tmp/never-himalaya-shell)"],
			input: payload.toString("base64"),
		})
		expect(JSON.parse(readFileSync(result.data?.stdoutPath as string, "utf8"))).toEqual(result.data?.output)
	})
	it("preserves UTF-8 characters split across output chunks", async () => {
		const r = await runHimalaya(["unicode"])
		expect(r.data?.output).toEqual({ text: "Καλημέρα" })
		expect(r.data?.stdout).toBe(JSON.stringify({ text: "Καλημέρα" }))
	})
	it("preserves complete large output on disk with a bounded preview", async () => {
		const r = await runHimalaya(["large"])
		expect(r.ok).toBe(true)
		expect(r.data).toMatchObject({ stdoutTruncated: true, stdoutBytes: 200000 })
		expect((r.data?.stdout as string).length).toBe(65536)
		expect(readFileSync(r.data?.stdoutPath as string).length).toBe(200000)
	})
	it("distinguishes a sent message from its failed saved copy", async () => {
		const r = await runHimalaya(["partial"])
		expect(r).toMatchObject({ ok: false, data: { exitCode: 1, sent: true, saveCopyFailed: true } })
	})
	it("supports background input, EOF, status, and owner isolation", async () => {
		const r = await runHimalaya(["receive"], { background: true })
		const id = r.data?.processId as string
		expect(r.data?.running).toBe(true)
		state.user = "other"
		expect(() => himalayaProcessStatus(id)).toThrow("not found")
		expect(() => himalayaProcessInput(id, "bad")).toThrow("not found")
		state.user = "user-1"
		himalayaProcessInput(id, "hello", true)
		await vi.waitFor(() => expect(himalayaProcessStatus(id).data?.running).toBe(false))
		expect(himalayaProcessStatus(id).data?.output).toEqual({
			args: ["receive"],
			input: Buffer.from("hello").toString("base64"),
		})
	})
	it("terminates timed-out, cancelled, and shutdown processes", async () => {
		const timed = await runHimalaya(["wait"], { timeout_seconds: 0.05 })
		expect(timed).toMatchObject({ ok: false, data: { running: false, reason: "timeout" } })
		const running = await runHimalaya(["wait"], { background: true, timeout_seconds: 0 })
		expect(await himalayaProcessCancel(running.data?.processId as string)).toMatchObject({
			ok: false,
			data: { running: false, reason: "cancelled" },
		})
		const controller = new AbortController()
		const promise = runHimalaya(["wait"], {}, controller.signal)
		controller.abort()
		expect(await promise).toMatchObject({ ok: false, data: { reason: "cancelled" } })
		const last = await runHimalaya(["wait"], { background: true })
		await shutdownHimalaya()
		expect(himalayaProcessStatus(last.data?.processId as string).data?.running).toBe(false)
	})
	it("reports a missing binary and validates input before starting a process", async () => {
		runtime.himalayaBinary = join(state.root, "missing")
		expect(await runHimalaya(["--version"])).toMatchObject({ ok: false, data: { exitCode: -1 } })
		await expect(runHimalaya([], { stdin: "a", stdin_base64: "YQ==" })).rejects.toThrow("not both")
		await expect(runHimalaya([], { stdin_base64: "invalid" })).rejects.toThrow("canonical Base64")
		await expect(runHimalaya([], { timeout_seconds: -1 })).rejects.toThrow("nonnegative")
	})
})

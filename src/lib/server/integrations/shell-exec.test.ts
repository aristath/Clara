import { mkdtempSync, existsSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { expect, it, vi } from "vitest"
import { runCommand } from "./shell-exec"

it("captures both streams, exit status and UTF-8 output", async () => {
	const result = await runCommand("printf 'Καλημέρα'; printf 'problem' >&2; exit 7", {})
	expect(result).toMatchObject({ stdout: "Καλημέρα", stderr: "problem", exitCode: 7, timedOut: false })
})

it("kills shell descendants before returning cancellation, including a child ignoring SIGTERM", async () => {
	const dir = mkdtempSync(join(tmpdir(), "clara-shell-cancel-"))
	const ready = join(dir, "ready"),
		marker = join(dir, "late")
	const controller = new AbortController()
	const command = `python3 -c 'import signal,time; from pathlib import Path; signal.signal(signal.SIGTERM,signal.SIG_IGN); Path("${ready}").touch(); time.sleep(1); Path("${marker}").touch()' & wait`
	const running = runCommand(command, { signal: controller.signal })
	try {
		await vi.waitFor(() => expect(existsSync(ready)).toBe(true))
		controller.abort()
		expect(await running).toMatchObject({ cancelled: true, exitCode: null })
		await new Promise((resolve) => setTimeout(resolve, 1100))
		expect(existsSync(marker)).toBe(false)
	} finally {
		controller.abort()
		await running
		rmSync(dir, { recursive: true, force: true })
	}
})

it("enforces timeouts on the process group", async () => {
	const result = await runCommand("sleep 20 & wait", { timeoutMs: 20 })
	expect(result).toMatchObject({ timedOut: true, exitCode: null })
})

it("bounds captured output and terminates a command exceeding the limit", async () => {
	const result = await runCommand("python3 -c 'import sys; sys.stdout.write(\"x\" * (9 * 1024 * 1024))'", {})
	expect(Buffer.byteLength(result.stdout)).toBe(8 * 1024 * 1024)
	expect(result.exitCode).toBeNull()
	expect(result.stderr).toContain("output exceeded")
})

it("does not start a command whose signal was already aborted", async () => {
	const dir = mkdtempSync(join(tmpdir(), "clara-shell-aborted-")),
		marker = join(dir, "marker")
	try {
		expect(await runCommand(`touch '${marker}'`, { signal: AbortSignal.abort() })).toMatchObject({
			cancelled: true,
		})
		expect(existsSync(marker)).toBe(false)
	} finally {
		rmSync(dir, { recursive: true, force: true })
	}
})

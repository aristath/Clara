import { readFileSync, mkdtempSync, existsSync, rmSync, writeFileSync } from "node:fs"
import { join, resolve } from "node:path"
import { tmpdir } from "node:os"
import { expect, it, vi } from "vitest"
import { runCommand, type ShellExecResult } from "./shell-exec"
import { openNativeProcess, runNativeProcess } from "./process-runtime"

const predecessor = JSON.parse(readFileSync("packages/process-runtime/testdata/predecessor.json", "utf8")) as {
	commands: {
		name: string
		command: string
		options: Parameters<typeof runCommand>[1]
		result: Awaited<ReturnType<typeof runCommand>>
	}[]
	terminal: { first: string; modes: string; second: string; exitCode: number }
}
const boundaryPredecessor = JSON.parse(
	readFileSync("packages/process-runtime/testdata/boundary-predecessor.json", "utf8"),
) as { environment: ShellExecResult; invalidCwd: ShellExecResult }
it("matches actual predecessor command results", async () => {
	for (const entry of predecessor.commands)
		expect(await runCommand(entry.command, entry.options), entry.name).toEqual(entry.result)
})
it("transports exact argv and binary output through the existing process owner", async () => {
	const literal = "literal; $(not-a-command) Καλημέρα\n"
	const native = openNativeProcess<{
		stdout: string
		stderr: string
		stdoutBytes: string
		stderrBytes: string
		exitCode: number
	}>({
		file: "/bin/sh",
		args: ["-c", `printf '\\377\\000%s' "$1"; printf '%s' "$VALUE" >&2`, "fixture", literal],
		env: { VALUE: "child" },
		replaceEnv: true,
		binary: true,
	})
	let result
	for await (const event of native.events) if (event.type === "result") result = event.result
	if (!result) throw new Error("Native process did not return its binary result")
	expect(result.exitCode).toBe(0)
	expect(Buffer.from(result.stdoutBytes, "base64")).toEqual(
		Buffer.concat([Buffer.from([255, 0]), Buffer.from(literal)]),
	)
	expect(Buffer.from(result.stderrBytes, "base64").toString()).toBe("child")
	expect(result).toMatchObject({ stdout: "", stderr: "" })
})
it("preserves detached background command behavior", async () => {
	const root = mkdtempSync(join(tmpdir(), "clara-process-background-")),
		marker = join(root, "done")
	try {
		expect((await runCommand(`(sleep 0.1; touch '${marker}') >/dev/null 2>&1 &`, {})).exitCode).toBe(0)
		await vi.waitFor(() => expect(existsSync(marker)).toBe(true))
	} finally {
		rmSync(root, { recursive: true, force: true })
	}
})
it("preserves real PTY mode, Unicode, resize, and exit behavior", async () => {
	const native = openNativeProcess({ terminal: true, cwd: "/tmp", cols: 81, rows: 25 })
	let text = "",
		exit: number | undefined,
		resized = false
	const work = (async () => {
		for await (const event of native.events) {
			if (event.type === "output") {
				text += event.data
				native.send({ type: "ack", bytes: Buffer.byteLength(event.data!) })
				if (text.includes("\r\nREADY\r\n") && !resized) {
					resized = true
					native.send({ type: "resize", cols: "101", rows: "37" })
					native.send({
						type: "input",
						data: "printf '\\nSECOND:'; stty size; printf 'UNICODE:Καλημέρα\\n'; exit 7\n",
					})
				}
			} else if (event.type === "exit") exit = event.exitCode
		}
	})()
	try {
		native.send({
			type: "input",
			data: "stty -echo; printf '\\nFIRST:'; test -t 0 && printf tty; printf ':%s:%s:' \"$TERM\" \"$COLORTERM\"; stty size; printf 'MODES:'; stty -g; printf 'READY\\n'\n",
		})
		await work
		expect(/FIRST:(tty:[^\r\n]+)/.exec(text)?.[1]).toBe(predecessor.terminal.first)
		expect(/\r\nMODES:([0-9a-f:]+)/.exec(text)?.[1]).toBe(predecessor.terminal.modes)
		expect(/SECOND:([^\r\n]+)/.exec(text)?.[1]).toBe(predecessor.terminal.second)
		expect(text).toContain("UNICODE:Καλημέρα\r\n")
		expect(exit).toBe(predecessor.terminal.exitCode)
	} finally {
		native.close()
		await work
	}
}, 10000)

it.each(["cancel", "owner-loss"])(
	"cleans internal JavaScript helper sessions after %s",
	async (mode) => {
		const root = mkdtempSync(join(tmpdir(), "clara-helper-sessions-")),
			ready = join(root, "child.pid"),
			helper = join(root, "helper.mjs"),
			abort = new AbortController()
		writeFileSync(
			helper,
			`import {spawnSync} from "node:child_process";
		const child=spawnSync("/bin/sh",["-c",'trap "" TERM; echo $$ > "$1"; while :; do sleep 0.02; done',"held",${JSON.stringify(ready)}],{encoding:"utf8"});
		if(child.error)throw child.error;`,
		)
		const running = runNativeProcess(
			{
				file: resolve(".bin/core-test-owner"),
				args: ["--javascript-module", helper],
				cwd: root,
				ownDescendantSessions: true,
			},
			abort.signal,
		)
		void running.catch(() => undefined)
		let child = 0,
			utility = 0
		const identities = new Map<number, string>()
		const fields = (pid: number) =>
			readFileSync(`/proc/${pid}/stat`, "utf8").split(") ").slice(1).join(") ").trim().split(/\s+/)
		const stopped = (pid: number) => {
			try {
				const current = fields(pid)
				return current[0] === "Z" || (identities.has(pid) && current[19] !== identities.get(pid))
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code === "ENOENT") return true
				throw error
			}
		}
		try {
			await vi.waitFor(() => {
				child = Number(readFileSync(ready, "utf8"))
				expect(child).toBeGreaterThan(0)
			})
			utility = Number(fields(child)[1])
			for (const pid of [child, utility]) identities.set(pid, fields(pid)[19])
			if (mode === "cancel") {
				abort.abort()
				expect(await running).toMatchObject({ cancelled: true })
			} else {
				const owner = Number(fields(utility)[1])
				expect(readFileSync(`/proc/${owner}/cmdline`, "utf8")).toContain("process-runtime")
				process.kill(owner, "SIGKILL")
				await expect(running).rejects.toMatchObject({ outcomeUnknown: true })
			}
			await vi.waitFor(() => expect(stopped(child)).toBe(true))
			await vi.waitFor(() => expect(stopped(utility)).toBe(true))
		} finally {
			abort.abort()
			await running.catch(() => undefined)
			for (const pid of [child, utility]) if (pid && !stopped(pid)) process.kill(pid, "SIGKILL")
			rmSync(root, { recursive: true, force: true })
		}
	},
	15000,
)

it("does not replay work after owner loss and stops its ignoring descendants", async () => {
	const { readFileSync } = await import("node:fs")
	const root = mkdtempSync(join(tmpdir(), "clara-process-loss-")),
		ready = join(root, "ready"),
		marker = join(root, "late"),
		effects = join(root, "effects")
	const command = `printf effect >> '${effects}'; printf '%s' "$$" > '${ready}'; python3 -c 'import signal,time;from pathlib import Path;signal.signal(signal.SIGHUP,signal.SIG_IGN);signal.signal(signal.SIGTERM,signal.SIG_IGN);Path("${ready}.child").touch();time.sleep(2);Path("${marker}").touch()' & wait`
	const result = runCommand(command, {})
	// Register rejection before intentionally terminating the private owner.
	const rejected = expect(result).rejects.toThrow(/not replayed/)
	try {
		await vi.waitFor(() => expect(existsSync(ready + ".child")).toBe(true))
		const shell = readFileSync(ready, "utf8"),
			status = readFileSync(`/proc/${shell}/status`, "utf8")
		const owner = Number(/^PPid:\s+(\d+)/m.exec(status)![1])
		process.kill(owner, "SIGKILL")
		await rejected
		await new Promise((resolve) => setTimeout(resolve, 2100))
		expect(readFileSync(effects, "utf8")).toBe("effect")
		expect(existsSync(marker)).toBe(false)
	} finally {
		rmSync(root, { recursive: true, force: true })
	}
}, 10000)

it("pauses output until acknowledged and resumes without losing terminal bytes", async () => {
	const native = openNativeProcess({ terminal: true, cwd: "/tmp" })
	let text = "",
		acknowledging = false
	const work = (async () => {
		for await (const event of native.events)
			if (event.type === "output") {
				text += event.data
				if (acknowledging) native.send({ type: "ack", bytes: Buffer.byteLength(event.data!) })
			}
	})()
	try {
		native.send({
			type: "input",
			data: 'stty -echo; python3 -c \'import sys;sys.stdout.write("x" * (1024 * 1024));sys.stdout.flush();print("FLOW_DONE")\'; exit\n',
		})
		await vi.waitFor(() => expect(text.length).toBeGreaterThan(128 * 1024), { timeout: 5000 })
		await new Promise((resolve) => setTimeout(resolve, 80))
		expect(text.length).toBeLessThan(192 * 1024)
		acknowledging = true
		native.send({ type: "ack", bytes: Buffer.byteLength(text) })
		await work
		expect(text).toContain("x".repeat(1024 * 1024) + "FLOW_DONE\r\n")
	} finally {
		native.close()
		await work
	}
}, 10000)

it("closing a PTY stops its foreground job even when it ignores termination", async () => {
	const root = mkdtempSync(join(tmpdir(), "clara-terminal-cancel-")),
		marker = join(root, "late")
	const native = openNativeProcess({ terminal: true, cwd: root })
	let text = ""
	const work = (async () => {
		for await (const event of native.events)
			if (event.type === "output") {
				text += event.data
				native.send({ type: "ack", bytes: Buffer.byteLength(event.data!) })
			}
	})()
	try {
		native.send({
			type: "input",
			data: `stty -echo; python3 -c 'import signal,time;from pathlib import Path;signal.signal(signal.SIGHUP,signal.SIG_IGN);signal.signal(signal.SIGTERM,signal.SIG_IGN);print("\\nREADY_FOR_CLOSE",flush=True);time.sleep(2);Path("${marker}").touch()'\n`,
		})
		await vi.waitFor(() => expect(text).toContain("\r\nREADY_FOR_CLOSE\r\n"), { timeout: 5000 })
		native.close()
		await work
		await new Promise((resolve) => setTimeout(resolve, 2100))
		expect(existsSync(marker)).toBe(false)
	} finally {
		native.close()
		await work
		rmSync(root, { recursive: true, force: true })
	}
}, 10000)

it("keeps acknowledgements responsive while pasted input waits for the foreground reader", async () => {
	const native = openNativeProcess({ terminal: true, cwd: "/tmp" })
	let text = "",
		acknowledging = false
	const work = (async () => {
		for await (const event of native.events)
			if (event.type === "output") {
				text += event.data
				if (acknowledging) native.send({ type: "ack", bytes: Buffer.byteLength(event.data!) })
			}
	})()
	try {
		native.send({
			type: "input",
			data: 'stty -echo -icanon; python3 -c \'import sys;sys.stdout.write("x" * (1024*1024));sys.stdout.flush();data=sys.stdin.buffer.read(256*1024);print("INPUT_DONE:"+str(len(data)),flush=True)\'; exit\n',
		})
		await vi.waitFor(() => expect(text.length).toBeGreaterThan(128 * 1024), { timeout: 5000 })
		for (let i = 0; i < 32; i++) native.send({ type: "input", data: "a".repeat(8192) })
		acknowledging = true
		native.send({ type: "ack", bytes: Buffer.byteLength(text) })
		await vi.waitFor(() => expect(text).toContain("INPUT_DONE:262144"), { timeout: 2000 })
		await work
	} finally {
		native.close()
		await work
	}
}, 10000)

it("preserves child environment coercion and explicit removal", async () => {
	const previous = process.env.CLARA_PROCESS_REMOVED
	process.env.CLARA_PROCESS_REMOVED = "parent"
	try {
		const env = {
			CLARA_PROCESS_REMOVED: undefined,
			CLARA_PROCESS_NUMBER: 3,
			CLARA_PROCESS_NULL: null,
		} as unknown as Record<string, string>
		const result = await runCommand(
			`printf '%s|%s|%s' "\${CLARA_PROCESS_REMOVED-unset}" "$CLARA_PROCESS_NUMBER" "$CLARA_PROCESS_NULL"`,
			{ env },
		)
		expect(result).toEqual(boundaryPredecessor.environment)
	} finally {
		if (previous === undefined) delete process.env.CLARA_PROCESS_REMOVED
		else process.env.CLARA_PROCESS_REMOVED = previous
	}
})

it("retains an accepted result when the owner exits abnormally afterwards", async () => {
	const { mkdirSync, writeFileSync } = await import("node:fs")
	const { resolve } = await import("node:path")
	const root = mkdtempSync(join(tmpdir(), "clara-process-accepted-"))
	const binary = resolve(".bin/process-runtime")
	mkdirSync(join(root, ".bin"))
	writeFileSync(join(root, ".bin/process-runtime"), `#!/bin/sh\n'${binary.replace(/'/g, "'\\''")}' "$@"\nexit 7\n`, {
		mode: 0o700,
	})
	vi.resetModules()
	vi.doMock("../core/app-root", () => ({ appRoot: () => root }))
	try {
		const { runCommand: run } = await import("./shell-exec")
		expect(await run("printf accepted", {})).toMatchObject({ stdout: "accepted", exitCode: 0 })
	} finally {
		vi.doUnmock("../core/app-root")
		vi.resetModules()
		rmSync(root, { recursive: true, force: true })
	}
})

it("preserves native launch errno without silently changing an unavailable working directory", async () => {
	const result = await runCommand("printf unreachable", { cwd: "/does-not-exist-clara-process-fixture" })
	expect(result).toMatchObject({
		stdout: "",
		exitCode: boundaryPredecessor.invalidCwd.exitCode,
		timedOut: false,
		signal: null,
	})
	expect(result.stderr).toContain("/does-not-exist-clara-process-fixture")
})

it("retains uncertainty when a successful owner loses its result and cleanup cannot start", async () => {
	const { mkdirSync, writeFileSync } = await import("node:fs")
	const { resolve } = await import("node:path")
	const root = mkdtempSync(join(tmpdir(), "clara-process-missing-result-"))
	const binary = resolve(".bin/process-runtime")
	const effect = join(root, "effect")
	mkdirSync(join(root, ".bin"))
	writeFileSync(
		join(root, ".bin/process-runtime"),
		`#!/bin/sh\n'${binary.replace(/'/g, "'\\''")}' "$@" | python3 -u -c 'import json,sys; [sys.stdout.write(line) for line in sys.stdin if json.loads(line).get("type") != "result"]'\nrm -- "$0"\n`,
		{ mode: 0o700 },
	)
	vi.resetModules()
	vi.doMock("../core/app-root", () => ({ appRoot: () => root }))
	try {
		const { runCommand: run } = await import("./shell-exec")
		await expect(run(`printf once >> '${effect}'`, {})).rejects.toMatchObject({ outcomeUnknown: true })
		expect(readFileSync(effect, "utf8")).toBe("once")
	} finally {
		vi.doUnmock("../core/app-root")
		vi.resetModules()
		rmSync(root, { recursive: true, force: true })
	}
})

it("losing the native owner before admission starts no untracked command", async () => {
	const { spawn } = await import("node:child_process")
	const { createInterface } = await import("node:readline")
	const { resolve } = await import("node:path")
	const root = mkdtempSync(join(tmpdir(), "clara-process-unadmitted-")),
		marker = join(root, "effect")
	const owner = spawn(resolve(".bin/process-runtime"), [], { stdio: ["pipe", "pipe", "ignore"] })
	const closed = new Promise((resolve) => owner.once("close", resolve))
	const lines = createInterface({ input: owner.stdout })
	try {
		owner.stdin.write(JSON.stringify({ command: `touch '${marker}'` }) + "\n")
		const first = await lines[Symbol.asyncIterator]().next()
		const started = JSON.parse(first.value!) as { type: string; pid: number }
		expect(started.type).toBe("started")
		expect(existsSync(marker)).toBe(false)
		owner.kill("SIGKILL")
		await closed
		await vi.waitFor(() => {
			let alive = false
			try {
				alive = !readFileSync(`/proc/${started.pid}/stat`, "utf8").includes(") Z ")
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error
			}
			expect(alive).toBe(false)
		})
		expect(existsSync(marker)).toBe(false)
	} finally {
		owner.kill("SIGKILL")
		owner.stdin.destroy()
		lines.close()
		await closed
		rmSync(root, { recursive: true, force: true })
	}
})

it("finishes cancellation even when a deliberately detached process retains its output pipes", async () => {
	const root = mkdtempSync(join(tmpdir(), "clara-detached-pipes-")),
		ready = join(root, "ready"),
		abort = new AbortController()
	const running = runCommand(
		`printf retained; setsid python3 -c 'import os,time;from pathlib import Path;Path("${ready}").write_text(str(os.getpid()));time.sleep(5)' & wait`,
		{ signal: abort.signal },
	)
	let pid = 0
	try {
		await vi.waitFor(() => expect(existsSync(ready)).toBe(true))
		pid = Number(readFileSync(ready, "utf8"))
		abort.abort()
		expect(await running).toMatchObject({ stdout: "retained", cancelled: true, exitCode: null })
		// A deliberate new session is outside the invocation's owned session.
		expect(() => process.kill(pid, 0)).not.toThrow()
	} finally {
		abort.abort()
		await running.catch(() => undefined)
		if (pid)
			try {
				process.kill(pid, "SIGKILL")
			} catch (error) {
				expect((error as NodeJS.ErrnoException).code).toBe("ESRCH")
			}
		rmSync(root, { recursive: true, force: true })
	}
}, 10000)

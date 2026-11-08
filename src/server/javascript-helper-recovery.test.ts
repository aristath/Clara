import { randomUUID } from "node:crypto"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { expect, it, vi } from "vitest"
import { CLARA_DIR } from "$lib/server/core/paths"
import { shellQuote } from "$lib/server/integrations/shell-exec"
import { acknowledgeNativeTool, invokeNativeTool, stopToolJobs } from "$lib/server/tools/jobs/service"
import { enableTestCoreEffects, restartTestCoreOwner } from "./test-core-owner"

it("recovers the original Go JavaScript helper after Core dies between its local append and result", async () => {
	const directory = mkdtempSync(join(tmpdir(), "clara-js-helper-recovery-"))
	const counter = join(directory, "counter"),
		gate = join(directory, "release"),
		identity = join(directory, "pid")
	const filename = join(directory, "helper.mjs")
	writeFileSync(
		filename,
		`import {appendFileSync, readFileSync, writeFileSync} from "node:fs";
		import {spawnSync} from "node:child_process";
		appendFileSync(process.argv[2], "x");
		writeFileSync(process.argv[4], readFileSync("/proc/self/stat", "utf8").split(" ")[0]);
		const held = spawnSync("/bin/sh", ["-c", 'while [ ! -f "$1" ]; do sleep 0.01; done; printf released', "gate", process.argv[3]], {encoding: "utf8"});
		if (held.error || held.status !== 0) throw held.error || new Error(held.stderr);
		process.stdout.write(JSON.stringify({result: "original", child: held.stdout}));`,
	)
	const controller = new AbortController()
	const request = {
		name: "run_shell",
		args: {
			command: [resolve(".bin/core-test-owner"), "--javascript-module", filename, counter, gate, identity]
				.map(shellQuote)
				.join(" "),
		},
		callId: randomUUID(),
		owner: { userId: "user-1", runId: randomUUID(), profile: "playbooks" as const, workspace: directory },
		resources: [],
		dependencies: [],
		signal: controller.signal,
	}
	let pending: ReturnType<typeof invokeNativeTool> | undefined
	try {
		await enableTestCoreEffects(CLARA_DIR)
		pending = invokeNativeTool(request)
		void pending.catch(() => undefined)
		let pid = 0
		await vi.waitFor(
			() => {
				pid = Number(readFileSync(identity, "utf8"))
				expect(pid).toBeGreaterThan(0)
			},
			{ timeout: 5000 },
		)
		expect(readFileSync(counter, "utf8")).toBe("x")
		const replacement = await restartTestCoreOwner("SIGKILL")
		expect(replacement.after).not.toBe(replacement.before)
		expect(() => process.kill(pid, 0)).not.toThrow()
		writeFileSync(gate, "")
		expect(await pending).toMatchObject({
			ok: true,
			text: JSON.stringify({ result: "original", child: "released" }),
		})
		expect(readFileSync(counter, "utf8")).toBe("x")
		expect(Number(readFileSync(identity, "utf8"))).toBe(pid)
		await acknowledgeNativeTool(request)
	} finally {
		writeFileSync(gate, "")
		controller.abort()
		await pending?.catch(() => undefined)
		await stopToolJobs()
		rmSync(directory, { recursive: true, force: true })
	}
}, 15000)

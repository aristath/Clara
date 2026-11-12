import { randomUUID } from "node:crypto"
import { mkdirSync, readFileSync, rmSync, writeFileSync, existsSync } from "node:fs"
import { dirname, join } from "node:path"
import { afterAll, afterEach, beforeAll, expect, it, vi } from "vitest"
import { CLARA_DIR, PLAYBOOKS_DIR } from "$lib/server/core/paths"
import { nativeRuntime } from "./native-playbook-test-support"
import { loadDeviceSettings } from "$lib/server/core/settings"
import { settingsMutation } from "$lib/server/core/settings-engine"
import { modelTestClient } from "$lib/server/llm/http-test-support"
import { stopPlaybookQueue } from "$lib/server/playbooks/queue-worker"
import { acknowledgeNativeTool, invokeNativeTool, stopToolJobs } from "$lib/server/tools/jobs/service"
import type { ToolResult } from "$lib/server/tools/types"
import { restartTestCoreOwner, testCoreAppRoot } from "./test-core-owner"
import * as contextProviders from "./native-playbook-test-support"

const directories: string[] = []
beforeAll(async () => {
	const client = await modelTestClient(() => {
		throw new Error("These JavaScript playbooks must not dispatch inference")
	}, "file")
	await settingsMutation("write-device", {
		value: {
			...loadDeviceSettings(),
			defaultModel: "fixture",
			llmBaseUrl: client.baseURL,
			llmApiKey: client.apiKey,
			mcpServers: [],
		},
	})
})
afterEach(async () => {
	await stopToolJobs()
})
afterAll(async () => {
	await stopPlaybookQueue()
	await stopToolJobs()
	for (const directory of directories) rmSync(directory, { recursive: true, force: true })
})

function install(source: string, files: Record<string, string> = {}) {
	const id = `javascript-${randomUUID()}`,
		directory = join(PLAYBOOKS_DIR, id),
		work = join(CLARA_DIR, "javascript-tests", id)
	directories.push(directory, work)
	mkdirSync(directory, { recursive: true })
	mkdirSync(work, { recursive: true })
	writeFileSync(join(directory, "playbook.json"), JSON.stringify({ name: id, runAs: "caller", cwd: work }))
	writeFileSync(join(directory, "playbook.js"), source)
	for (const [name, content] of Object.entries(files)) {
		const filename = join(directory, name)
		mkdirSync(dirname(filename), { recursive: true })
		writeFileSync(filename, content)
	}
	return { id, directory, work }
}

function invocation(definition: ReturnType<typeof install>) {
	return {
		name: "run_playbook",
		args: { playbook_id: definition.id, inputs: { VALUE: "before", WORK: definition.work } },
		callId: randomUUID(),
		owner: { userId: "user-1", runId: randomUUID(), profile: "playbooks" as const, workspace: definition.work },
		resources: [],
		dependencies: [],
	}
}

async function execute(definition: ReturnType<typeof install>) {
	const request = invocation(definition)
	const result = (await invokeNativeTool(request)) as ToolResult
	await acknowledgeNativeTool(request)
	const runId = String(result.data?.runId)
	const app = nativeRuntime
	const completion = app.listPlaybookRunEvents(runId).find((event) => event.eventType === "node:complete")
		?.payload as { output?: string } | undefined
	return { result, run: app.getPlaybookRun(runId), output: completion?.output }
}

it.each([
	{
		name: "explicit input overrides injected defaults",
		source: `await run("probe.sh", {env: {CLARA_APP_ROOT: "override"}})`,
		probe: `printf '%s' "$CLARA_APP_ROOT"`,
		output: "override",
	},
	{
		name: "mutable script inputs reach children",
		source: `process.env.VALUE="changed"; await run("probe.sh")`,
		probe: `printf '%s' "$VALUE"`,
		output: "changed",
	},
	{
		name: "timers, fetch and Buffer remain available",
		source: `await new Promise(resolve=>setTimeout(resolve,1)); await run("probe.sh", {env:{VALUE:[typeof setTimeout,typeof fetch,Buffer.from("hi").toString("base64")].join(" ")}})`,
		probe: `printf '%s' "$VALUE"`,
		output: "function function aGk=",
	},
])("keeps $name through the public playbook tool", async ({ source, probe, output }) => {
	const completed = await execute(install(source, { "probe.sh": probe }))
	expect(completed.result).toMatchObject({ ok: true, data: { status: "succeeded", final: true } })
	expect(completed.output).toBe(output)
})

it("resolves helper scripts from the definition and injects application paths while using the configured working directory", async () => {
	const definition = install(`await run("probe.sh")`, {
		"probe.sh": `printf '{"app":"%s","data":"%s","cwd":"%s"}' "$CLARA_APP_ROOT" "$CLARA_DATA_DIR" "$(pwd)"`,
	})
	const completed = await execute(definition)
	expect(completed.result.ok).toBe(true)
	expect(JSON.parse(completed.output!)).toEqual({
		app: testCoreAppRoot(CLARA_DIR),
		data: CLARA_DIR,
		cwd: definition.work,
	})
})

it("resolves a relative helper cwd from the definition directory", async () => {
	const definition = install(`await run("probe.sh", {cwd: "./child"})`, { "probe.sh": "pwd", "child/keep": "" })
	const completed = await execute(definition)
	expect(completed.result.ok).toBe(true)
	expect(completed.output).toBe(join(definition.directory, "child") + "\n")
})

it("preserves the last helper output when process.exit(0) completes the playbook", async () => {
	const definition = install(`await run("probe.sh"); process.exit(0); await run("never.sh")`, {
		"probe.sh": "printf original",
		"never.sh": `printf unexpected > "$WORK/never"`,
	})
	const completed = await execute(definition)
	expect(completed.result).toMatchObject({ ok: true, data: { status: "succeeded", final: true } })
	expect(completed.output).toBe("original")
	expect(existsSync(join(definition.work, "never"))).toBe(false)
})

it("reports a selected nonzero JavaScript exit through the public run result", async () => {
	const completed = await execute(install("process.exit(3)"))
	expect(completed.result).toMatchObject({ ok: false, data: { status: "failed", final: true } })
	expect(completed.result.text).toContain("exited with code 3")
	expect(completed.run?.status).toBe("failed")
})

it("loads helper ES modules, CommonJS imports and sibling files through run()", async () => {
	const definition = install(`await run("helper.mjs", {env: {VALUE: "module"}})`, {
		"helper.mjs": `import {readFileSync} from "node:fs";
			import helper from "./sibling.cjs";
			process.stdout.write(JSON.stringify({input:readFileSync(new URL("./input.txt",import.meta.url),"utf8"), helper:helper.value, value:process.env.VALUE, cwd:process.cwd()}));`,
		"sibling.cjs": `module.exports={value:"CommonJS"};`,
		"input.txt": "α🐾",
	})
	const completed = await execute(definition)
	expect(completed.result.ok).toBe(true)
	expect(JSON.parse(completed.output!)).toEqual({
		input: "α🐾",
		helper: "CommonJS",
		value: "module",
		cwd: definition.work,
	})
})

it("keeps native helper calls concurrent when one helper releases the other", async () => {
	const definition = install(
		`await Promise.all([run("wait.sh"),run("release.sh")]); await finish("both completed");`,
		{
			"wait.sh": `while [ ! -f "$WORK/release" ]; do sleep 0.01; done; printf first`,
			"release.sh": `printf released > "$WORK/release"; printf second`,
		},
	)
	const completed = await execute(definition)
	expect(completed.result).toMatchObject({ ok: true, data: { status: "succeeded", final: true } })
	expect(completed.output).toBe('{"type":"playbook-result","result":"both completed"}')
})

it("preserves the original JavaScript exception from lazy helper preparation", async () => {
	const completed = await execute(
		install(`const original={toString(){throw new Error("Exception must not be formatted");}};
		try { await finish({toJSON(){throw original}}); throw new Error("Preparation unexpectedly succeeded"); }
		catch(error){if(error!==original)throw new Error("Original exception identity lost");}
		await finish("recovered");`),
	)
	expect(completed.result).toMatchObject({ ok: true, data: { status: "succeeded", final: true } })
	expect(completed.output).toBe('{"type":"playbook-result","result":"recovered"}')
})

it("keeps a completed foreach helper result and its child writes across Core replacement", async () => {
	const definition = install("", {
		"held.sh": 'printf ready > "$WORK/ready"; while [ ! -f "$WORK/release" ]; do sleep 0.01; done',
	})
	writeFileSync(
		join(definition.directory, "playbook.js"),
		`const fs=require("node:fs"); const result=await toolResult("foreach",${JSON.stringify({
			items: ["a", "b"],
			concurrency: 1,
			body: {
				tool: "write_file",
				args: { path: join(definition.work, "counter"), content: { $loop: "item" }, append: true },
			},
		})}); console.log("foreach settled", result); await run("held.sh",{get env(){fs.writeFileSync(playbook.cwd+"/preparing","");while(!fs.existsSync(playbook.cwd+"/prepare-release")){};return {};}}); await finish(result);`,
	)
	const ready = Promise.withResolvers<void>()
	const publish = contextProviders.nativePlaybookTransport
	const observer = vi.spyOn(contextProviders, "nativePlaybookTransport").mockImplementation(async (args) => {
		const reply = await publish(args)
		if (
			args.provider === "playbook-transport" &&
			typeof args.line === "string" &&
			args.line.includes("foreach settled")
		)
			ready.resolve()
		return reply
	})
	const running = execute(definition)
	try {
		await Promise.race([
			ready.promise,
			running.then((completed) => {
				throw new Error(`Foreach returned before progress: ${completed.result.text}`)
			}),
		])
		await expect.poll(() => existsSync(join(definition.work, "preparing"))).toBe(true)
		expect(readFileSync(join(definition.work, "counter"), "utf8")).toBe("ab")
		await restartTestCoreOwner("SIGKILL")
		writeFileSync(join(definition.work, "prepare-release"), "release")
		writeFileSync(join(definition.work, "release"), "release")
		const completed = await running
		expect(completed.result, completed.result.text).toMatchObject({
			ok: true,
			data: { status: "succeeded", final: true },
		})
		expect(JSON.parse(completed.output!)).toMatchObject({
			type: "playbook-result",
			result: { ok: true, data: { completed: 2 } },
		})
		expect(readFileSync(join(definition.work, "counter"), "utf8")).toBe("ab")
	} finally {
		observer.mockRestore()
		writeFileSync(join(definition.work, "prepare-release"), "release")
		writeFileSync(join(definition.work, "release"), "release")
		await running
	}
}, 20000)

it("settles an accepted unawaited helper before completing the JavaScript run", async () => {
	const definition = install('run("held.sh");', {
		"held.sh":
			'printf x >> "$WORK/counter"; printf ready > "$WORK/ready"; while [ ! -f "$WORK/release" ]; do sleep 0.01; done; printf "saved output"',
	})
	let settled = false
	const running = execute(definition).then((result) => {
		settled = true
		return result
	})
	try {
		await expect.poll(() => existsSync(join(definition.work, "ready"))).toBe(true)
		expect(settled).toBe(false)
		writeFileSync(join(definition.work, "release"), "release")
		const completed = await running
		expect(completed.result).toMatchObject({ ok: true, data: { status: "succeeded", final: true } })
		expect(completed.output).toBe("saved output")
		expect(readFileSync(join(definition.work, "counter"), "utf8")).toBe("x")
	} finally {
		writeFileSync(join(definition.work, "release"), "release")
		await running
	}
}, 15000)

it("retains a script failure while progress delivery is paused and Core is replaced", async () => {
	const ready = Promise.withResolvers<void>()
	const released = Promise.withResolvers<void>()
	const publish = contextProviders.nativePlaybookTransport
	let held = false
	const observer = vi.spyOn(contextProviders, "nativePlaybookTransport").mockImplementation(async (args) => {
		const result = await publish(args)
		if (
			!held &&
			args.provider === "playbook-transport" &&
			typeof args.line === "string" &&
			args.line.startsWith("data: ")
		) {
			const event = JSON.parse(args.line.slice(6)) as { type: string; text?: string }
			if (event.type === "node:token" && event.text?.includes("before")) {
				held = true
				ready.resolve()
				await released.promise
			}
		}
		return result
	})
	const running = execute(install('console.log("before"); await Promise.resolve(); throw new Error("script failed")'))
	try {
		await Promise.race([
			ready.promise,
			running.then(() => {
				throw new Error("Run completed before progress was held")
			}),
		])
		await new Promise((resolve) => setImmediate(resolve))
		await restartTestCoreOwner("SIGKILL")
		released.resolve()
		const completed = await running
		expect(completed.result).toMatchObject({ ok: false, data: { status: "failed", final: true } })
		expect(completed.result.text).toContain("script failed")
		expect(completed.run?.status).toBe("failed")
	} finally {
		released.resolve()
		observer.mockRestore()
		await running
	}
}, 15000)

it("delivers console output across multiple retained process pages without dropping lines", async () => {
	const delivered = vi.spyOn(contextProviders, "nativePlaybookTransport")
	try {
		const completed = await execute(
			install(`for(let i=0;i<260;i++)console.log("page",i); await finish("complete");`),
		)
		expect(completed.result).toMatchObject({ ok: true, data: { status: "succeeded", final: true } })
		const runId = String(completed.result.data?.runId)
		const text = delivered.mock.calls
			.flatMap(([input]) => {
				if (
					input.provider !== "playbook-transport" ||
					input.id !== runId ||
					typeof input.line !== "string" ||
					!input.line.startsWith("data: ")
				)
					return []
				const event = JSON.parse(input.line.slice(6)) as { type: string; text?: string }
				return event.type === "node:token" ? [event.text ?? ""] : []
			})
			.join("")
		expect(text).toBe(Array.from({ length: 260 }, (_, i) => `page ${i}\n`).join(""))
	} finally {
		delivered.mockRestore()
	}
}, 15000)

it("does not repeat run() helper writes when Core dies before the original helper result", async () => {
	const definition = install(`await run("helper.mjs")`, {
		"helper.mjs": `import {appendFileSync,readFileSync,writeFileSync} from "node:fs";
			import {join} from "node:path";
			import {spawnSync} from "node:child_process";
			appendFileSync(join(process.env.WORK,"counter"),"x");
			writeFileSync(join(process.env.WORK,"pid"),readFileSync("/proc/self/stat","utf8").split(" ")[0]);
			const held=spawnSync("/bin/sh",["-c",'while [ ! -f "$1" ]; do sleep 0.01; done',"gate",join(process.env.WORK,"release")],{encoding:"utf8"});
			if(held.error||held.status!==0)throw held.error||new Error(held.stderr);
			process.stdout.write("original helper result");`,
	})
	const request = invocation(definition),
		controller = new AbortController()
	const pending = invokeNativeTool({ ...request, signal: controller.signal })
	void pending.catch(() => undefined)
	try {
		let pid = 0
		await vi.waitFor(
			() => {
				pid = Number(readFileSync(join(definition.work, "pid"), "utf8"))
				expect(pid).toBeGreaterThan(0)
			},
			{ timeout: 5000 },
		)
		expect(readFileSync(join(definition.work, "counter"), "utf8")).toBe("x")
		const replacement = await restartTestCoreOwner("SIGKILL")
		expect(replacement.after).not.toBe(replacement.before)
		expect(() => process.kill(pid, 0)).not.toThrow()
		writeFileSync(join(definition.work, "release"), "")
		const result = (await pending) as ToolResult
		expect(result).toMatchObject({ ok: true, data: { status: "succeeded", final: true } })
		const runId = String(result.data?.runId)
		const completion = nativeRuntime
			.listPlaybookRunEvents(runId)
			.find((event) => event.eventType === "node:complete")?.payload as { output?: string } | undefined
		expect(completion?.output).toBe("original helper result")
		expect(readFileSync(join(definition.work, "counter"), "utf8")).toBe("x")
		expect(Number(readFileSync(join(definition.work, "pid"), "utf8"))).toBe(pid)
		await acknowledgeNativeTool(request)
	} finally {
		writeFileSync(join(definition.work, "release"), "")
		controller.abort()
		await pending.catch(() => undefined)
	}
}, 15000)

it("does not repeat a write in playbook.js when Core dies while its shell helper is pending", async () => {
	const definition = install(
		`const fs=require("node:fs"),path=require("node:path");
		let local=1;
		fs.appendFileSync(path.join(process.env.WORK,"counter"),"x");
		const result=await run("gate.sh");
		local++;
		fs.writeFileSync(path.join(process.env.WORK,"tail"),local+":"+result);`,
		{
			"gate.sh": `printf ready > "$WORK/ready"; while [ ! -f "$WORK/release" ]; do sleep 0.01; done; printf original`,
		},
	)
	const request = invocation(definition),
		controller = new AbortController()
	const pending = invokeNativeTool({ ...request, signal: controller.signal })
	void pending.catch(() => undefined)
	try {
		await vi.waitFor(() => expect(existsSync(join(definition.work, "ready"))).toBe(true), { timeout: 5000 })
		expect(readFileSync(join(definition.work, "counter"), "utf8")).toBe("x")
		await restartTestCoreOwner("SIGKILL")
		writeFileSync(join(definition.work, "release"), "")
		expect(await pending).toMatchObject({ ok: true, data: { status: "succeeded", final: true } })
		expect(readFileSync(join(definition.work, "counter"), "utf8")).toBe("x")
		expect(readFileSync(join(definition.work, "tail"), "utf8")).toBe("2:original")
		await acknowledgeNativeTool(request)
	} finally {
		writeFileSync(join(definition.work, "release"), "")
		controller.abort()
		await pending.catch(() => undefined)
	}
}, 15000)

it("retains the final helper output when Core dies after finish() while the root VM is still active", async () => {
	const definition = install(`const fs=require("node:fs"),path=require("node:path");
		await finish({value:"original α🐾"});
		fs.appendFileSync(path.join(process.env.WORK,"counter"),"x");
		while(!fs.existsSync(path.join(process.env.WORK,"release")))await new Promise(resolve=>setTimeout(resolve,5));`)
	const request = invocation(definition),
		controller = new AbortController()
	const pending = invokeNativeTool({ ...request, signal: controller.signal })
	void pending.catch(() => undefined)
	try {
		await vi.waitFor(() => expect(readFileSync(join(definition.work, "counter"), "utf8")).toBe("x"), {
			timeout: 5000,
		})
		await restartTestCoreOwner("SIGKILL")
		writeFileSync(join(definition.work, "release"), "")
		const result = (await pending) as ToolResult
		expect(result).toMatchObject({ ok: true, data: { status: "succeeded", final: true } })
		const completion = nativeRuntime
			.listPlaybookRunEvents(String(result.data?.runId))
			.find((event) => event.eventType === "node:complete")?.payload as { output?: string } | undefined
		expect(completion?.output).toBe('{"type":"playbook-result","result":{"value":"original α🐾"}}')
		expect(readFileSync(join(definition.work, "counter"), "utf8")).toBe("x")
		await acknowledgeNativeTool(request)
	} finally {
		writeFileSync(join(definition.work, "release"), "")
		controller.abort()
		await pending.catch(() => undefined)
	}
}, 15000)

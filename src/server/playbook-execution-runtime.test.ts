import { randomUUID } from "node:crypto"
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { expect, it } from "vitest"
import { nativeRuntime, publishRuntimeOperations, observeNativePlaybookTransport } from "./native-playbook-test-support"
import { domainQueryAsync, executionHostIdentity, registerExecutionHost } from "$lib/server/core/domain-client"
import { executionEffect } from "$lib/server/core/execution-client"
import type { Settings } from "$lib/types/settings"
import { runWithUserContext } from "$lib/server/core/users"
import type { PlaybookDefinition } from "$lib/types/playbook"
import * as effects from "./native-physical-test-support"
import { restartTestCoreOwner } from "./test-core-owner"
import { RuntimeShutdownError } from "$lib/server/core/shutdown"
import { modelTestClient } from "$lib/server/llm/http-test-support"
import { domainObservations } from "$lib/server/core/domain-client"

async function runRegistered(
	id: string,
	playbook: PlaybookDefinition,
	settings: Settings,
	entry: { abort: AbortController },
	write: (line: string) => void,
	options: { durablePlaybookRunId: string; ignoreAgentIdle?: boolean },
) {
	registerExecutionHost()
	const release = observeNativePlaybookTransport(id, write)
	let cancellation: Promise<unknown> | undefined
	const cancel = () => {
		cancellation = domainQueryAsync({
			domain: "playbook-execution",
			command: "cancel",
			user: "user-1",
			executionHost: executionHostIdentity,
			id,
			wait: true,
			shutdown: entry.abort.signal.reason instanceof RuntimeShutdownError,
		})
	}
	entry.abort.signal.addEventListener("abort", cancel, { once: true })
	try {
		const reply = await domainQueryAsync<"done" | "error" | "cancelled">({
			domain: "playbook-execution",
			command: "run",
			user: "user-1",
			executionHost: executionHostIdentity,
			callId: `runtime-test:${id}`,
			runId: id,
			streamId: id,
			cancelled: entry.abort.signal.aborted,
			shutdown: entry.abort.signal.reason instanceof RuntimeShutdownError,
			request: { ...options, playbook, settings },
		})
		if (reply.error) throw new Error(reply.error)
		return reply.result
	} finally {
		entry.abort.signal.removeEventListener("abort", cancel)
		await cancellation
		release()
	}
}

it("runs the registered native owner through JavaScript, shell actions and retained process receipts", async () => {
	const root = mkdtempSync(join(tmpdir(), "clara-native-playbook-")),
		app = nativeRuntime
	try {
		await runWithUserContext("user-1", async () => {
			const id = randomUUID(),
				dir = join(root, "definition"),
				literal = "literal; $(never-executed)"
			mkdirSync(dir, { recursive: true })
			writeFileSync(
				join(dir, "helper.mjs"),
				`import {spawnSync} from "node:child_process";
const child=spawnSync("/bin/printf",["%s",process.env.VALUE],{encoding:"utf8"});
if(child.status!==0)throw new Error(child.stderr);
process.stdout.write(JSON.stringify({literal:child.stdout}));`,
			)
			writeFileSync(
				join(dir, "playbook.js"),
				`const direct=require("node:child_process").spawnSync("/bin/printf",["%s",${JSON.stringify(literal)}],{encoding:"utf8",env:{VALUE:${JSON.stringify(literal)}}});
if(direct.error||direct.status!==0||direct.stdout!==${JSON.stringify(literal)})throw direct.error||new Error("Native root arguments changed");
const result=JSON.parse(await run("helper.mjs",{env:{VALUE:${JSON.stringify(literal)}}}));
console.log("Native delivery",result.literal);
await finish({ok:true,text:"complete",data:result});`,
			)
			const book: PlaybookDefinition = {
				id: "native-runtime-fixture",
				name: "Native runtime",
				enabled: true,
				schedule: null,
				cwd: dir,
				playbookDir: dir,
				steps: [
					{ id: "shell", type: "shell", config: { command: "printf 'real native shell'" } },
					{ id: "script", type: "orchestrator", file: "playbook.js" },
				],
			}
			await publishRuntimeOperations([
				{
					method: "createPlaybookRun",
					args: [{ id, playbookId: book.id, mode: "manual", runAsUserId: "user-1", inputs: {} }],
				},
			])
			const lines: string[] = []
			await expect(
				runRegistered(
					id,
					book,
					{
						llmBaseUrl: "http://127.0.0.1:1/v1",
						llmApiKey: "",
						defaultModel: "unused",
						mcpServers: [],
						contextSize: 64000,
						workspace: dir,
					},
					{ abort: new AbortController() },
					(line) => lines.push(line),
					{ durablePlaybookRunId: id },
				),
			).resolves.toBe("done")
			expect(app.getPlaybookRun(id)?.status).toBe("succeeded")
			expect(app.getPlaybookStepOutput(id, "shell")).toBe("real native shell")
			expect(lines.join("")).toContain("Native delivery")
			expect(JSON.parse(app.getPlaybookRunOutput(id)!.output)).toEqual({
				type: "playbook-result",
				result: { ok: true, text: "complete", data: { literal } },
			})
			const inventory = (await effects.jobProviderEffect({ command: "list" })) as {
				calls: { input: { job: { owner: { runId?: string } } } }[]
			}
			expect(inventory.calls.filter((call) => call.input.job.owner.runId === id)).toEqual([])
			await restartTestCoreOwner()
			const replay = executionEffect<{ stream: { status: string; events: string[] } }>("contextProvider", {
				provider: "playbook-stream",
				id,
			})
			expect(replay.stream.status).toBe("done")
			expect(replay.stream.events.join("")).toContain("playbook-result")
		})
	} finally {
		rmSync(root, { recursive: true, force: true })
	}
})

it("keeps an in-flight model stream across Core loss without repeating inference or delivered tokens", async () => {
	const root = mkdtempSync(join(tmpdir(), "clara-native-model-stream-")),
		app = nativeRuntime
	let release!: () => void,
		requests = 0
	const held = new Promise<void>((resolve) => {
		release = resolve
	})
	const prefix = "Original stream α🐾",
		tail = " — accepted once."
	const client = await modelTestClient(
		() => {
			requests++
			return {
				async *[Symbol.asyncIterator]() {
					yield { choices: [{ delta: { content: prefix } }] }
					await held
					yield { choices: [{ delta: { content: tail } }] }
				},
			}
		},
		"test",
		[{ id: "native-stream-model", context: 64000 }],
	)
	const abort = new AbortController(),
		lines: string[] = []
	let pending: ReturnType<typeof runRegistered> | undefined
	try {
		await runWithUserContext("user-1", async () => {
			const id = randomUUID(),
				book: PlaybookDefinition = {
					id: "native-model-stream",
					name: "Native model stream",
					enabled: true,
					schedule: null,
					cwd: root,
					steps: [{ id: "answer", type: "prompt", config: { prompt: "Return the original response." } }],
				}
			await publishRuntimeOperations([
				{
					method: "createPlaybookRun",
					args: [{ id, playbookId: book.id, mode: "manual", runAsUserId: "user-1" }],
				},
			])
			pending = runRegistered(
				id,
				book,
				{
					defaultModel: "native-stream-model",
					llmBaseUrl: client.baseURL,
					llmApiKey: "test",
					contextSize: 64000,
					workspace: root,
					mcpServers: [],
				},
				{ abort },
				(line) => lines.push(line),
				{ durablePlaybookRunId: id, ignoreAgentIdle: true },
			)
			void pending.catch(() => undefined)
			await expect.poll(() => lines.join("").includes(prefix), { timeout: 10000 }).toBe(true)
			await expect
				.poll(
					() =>
						domainObservations().active.some((frame) => {
							const model = frame.playbookAgent as { request?: { published?: number } } | undefined
							return (model?.request?.published ?? 0) > 0
						}),
					{ timeout: 10000 },
				)
				.toBe(true)
			const replaced = await restartTestCoreOwner()
			expect(replaced.after).not.toBe(replaced.before)
			release()
			await expect(pending).resolves.toBe("done")
			expect(requests).toBe(1)
			expect(app.getPlaybookStepOutput(id, "answer")).toBe(prefix + tail)
			const tokens = lines
				.filter((line) => line.startsWith("data: "))
				.map((line) => JSON.parse(line.slice(6)) as { type: string; text?: string })
				.filter((event) => event.type === "node:token")
				.map((event) => event.text ?? "")
				.join("")
			expect(tokens.split(prefix)).toHaveLength(2)
			expect(tokens.split(tail)).toHaveLength(2)
			expect(app.listPlaybookRunEvents(id, 500).filter((event) => event.eventType === "run_end")).toHaveLength(1)
		})
	} finally {
		release()
		abort.abort()
		await pending?.catch(() => undefined)
		rmSync(root, { recursive: true, force: true })
	}
}, 20000)

it("cancels registered and pre-aborted native runs without dispatching later effects", async () => {
	const root = mkdtempSync(join(tmpdir(), "clara-native-cancel-")),
		app = nativeRuntime
	try {
		await runWithUserContext("user-1", async () => {
			for (const mode of ["before", "during", "shutdown"]) {
				const id = randomUUID(),
					dir = join(root, mode),
					marker = join(dir, "must-not-exist"),
					abort = new AbortController(),
					lines: string[] = []
				mkdirSync(dir, { recursive: true })
				writeFileSync(
					join(dir, "playbook.js"),
					`console.log("ready to cancel");await new Promise(resolve=>setTimeout(resolve,500));require("node:fs").writeFileSync(${JSON.stringify(marker)},"unexpected");`,
				)
				const book: PlaybookDefinition = {
					id: `native-cancel-${mode}`,
					name: "Native cancellation",
					enabled: true,
					schedule: null,
					cwd: dir,
					playbookDir: dir,
					steps: [{ id: "script", type: "orchestrator", file: "playbook.js" }],
				}
				await publishRuntimeOperations([
					{
						method: "createPlaybookRun",
						args: [{ id, playbookId: book.id, mode: "manual", runAsUserId: "user-1", inputs: {} }],
					},
				])
				if (mode === "before") abort.abort()
				await expect(
					runRegistered(
						id,
						book,
						{
							llmBaseUrl: "http://127.0.0.1:1/v1",
							llmApiKey: "",
							defaultModel: "unused",
							mcpServers: [],
							contextSize: 64000,
							workspace: dir,
						},
						{ abort },
						(line) => {
							lines.push(line)
							if (line.includes("ready to cancel"))
								abort.abort(mode === "shutdown" ? new RuntimeShutdownError() : undefined)
						},
						{ durablePlaybookRunId: id },
					),
				).resolves.toBe("cancelled")
				expect(existsSync(marker)).toBe(false)
				expect(app.getPlaybookRun(id)?.status).toBe(mode === "shutdown" ? "running" : "cancelled")
				if (mode === "before") expect(lines.join("")).not.toContain("ready to cancel")
			}
		})
	} finally {
		rmSync(root, { recursive: true, force: true })
	}
})

it("restores an active loop and JavaScript child process after Core loss without repeating the effect", async () => {
	const root = mkdtempSync(join(tmpdir(), "clara-native-active-recovery-")),
		app = nativeRuntime,
		dir = join(root, "definition"),
		marker = join(root, "physical-effects"),
		release = join(root, "release"),
		source = join(root, "source.txt"),
		abort = new AbortController()
	let pending: Promise<"done" | "error" | "cancelled"> | undefined
	try {
		await runWithUserContext("user-1", async () => {
			const id = randomUUID()
			mkdirSync(dir, { recursive: true })
			writeFileSync(source, "first\nsecond")
			writeFileSync(
				join(dir, "helper.mjs"),
				`import {spawnSync} from "node:child_process";
const result=spawnSync("/bin/sh",["-c",'printf x >> "$1"; while [ ! -f "$2" ]; do sleep 0.02; done; printf "accepted physical result"',"fixture",${JSON.stringify(marker)},${JSON.stringify(release)}],{encoding:"utf8"});
if(result.status!==0)throw new Error(result.stderr);
process.stdout.write(result.stdout);`,
			)
			writeFileSync(join(dir, "playbook.js"), 'await finish(await run("helper.mjs"));')
			const book: PlaybookDefinition = {
				id: "native-active-recovery",
				name: "Native active recovery",
				enabled: true,
				schedule: null,
				cwd: dir,
				playbookDir: dir,
				steps: [
					{
						id: "each",
						type: "loop",
						itemsFrom: source,
						parseAs: "lines",
						body: [{ id: "script", type: "orchestrator", file: "playbook.js", timeout: 10 }],
					},
				],
			}
			await publishRuntimeOperations([
				{
					method: "createPlaybookRun",
					args: [{ id, playbookId: book.id, mode: "manual", runAsUserId: "user-1", inputs: {} }],
				},
			])
			pending = runRegistered(
				id,
				book,
				{
					llmBaseUrl: "http://127.0.0.1:1/v1",
					llmApiKey: "",
					defaultModel: "unused",
					mcpServers: [],
					contextSize: 64000,
					workspace: dir,
				},
				{ abort },
				() => undefined,
				{ durablePlaybookRunId: id },
			)
			void pending.catch(() => undefined)
			await expect
				.poll(
					() => {
						if (["failed", "cancelled"].includes(app.getPlaybookRun(id)?.status ?? ""))
							throw new Error(JSON.stringify(app.listPlaybookRunEvents(id, 500)))
						return existsSync(marker) ? readFileSync(marker, "utf8") : ""
					},
					{ timeout: 10000 },
				)
				.toBe("x")
			writeFileSync(source, "must not replace the retained loop source")
			const replaced = await restartTestCoreOwner()
			expect(replaced.after).not.toBe(replaced.before)
			writeFileSync(release, "ready")
			await expect(pending).resolves.toBe("done")
			expect(readFileSync(marker, "utf8")).toBe("xx")
			expect(app.getPlaybookRun(id)?.status).toBe("succeeded")
			const events = app.listPlaybookRunEvents(id, 500)
			expect(events.filter((event) => event.eventType === "run_start")).toHaveLength(1)
			expect(
				events.filter(
					(event) =>
						event.eventType === "node:complete" && (event.payload as { id?: string }).id === "script",
				),
			).toHaveLength(2)
			expect(events.filter((event) => event.eventType === "run_end")).toHaveLength(1)
			expect(app.getPlaybookRunOutput(id)?.output).toContain("accepted physical result")
		})
	} finally {
		writeFileSync(release, "cleanup")
		abort.abort()
		await pending?.catch(() => undefined)
		rmSync(root, { recursive: true, force: true })
	}
}, 30000)

it("keeps the original JSON parse diagnostic as a native step failure", async () => {
	const root = mkdtempSync(join(tmpdir(), "clara-native-json-error-")),
		app = nativeRuntime,
		source = join(root, "items.json")
	try {
		await runWithUserContext("user-1", async () => {
			const id = randomUUID(),
				raw = "{invalid"
			writeFileSync(source, raw)
			let diagnostic = ""
			try {
				JSON.parse(raw)
			} catch (error) {
				diagnostic = (error as Error).message
			}
			const book: PlaybookDefinition = {
				id: "native-json-error",
				name: "JSON error",
				enabled: true,
				schedule: null,
				cwd: root,
				steps: [{ id: "each", type: "loop", itemsFrom: source, parseAs: "json-array", body: [] }],
			}
			await publishRuntimeOperations([
				{
					method: "createPlaybookRun",
					args: [{ id, playbookId: book.id, mode: "manual", runAsUserId: "user-1", inputs: {} }],
				},
			])
			await expect(
				runRegistered(
					id,
					book,
					{
						llmBaseUrl: "http://127.0.0.1:1/v1",
						llmApiKey: "",
						defaultModel: "unused",
						mcpServers: [],
						contextSize: 64000,
						workspace: root,
					},
					{ abort: new AbortController() },
					() => undefined,
					{ durablePlaybookRunId: id },
				),
			).resolves.toBe("error")
			const events = app.listPlaybookRunEvents(id, 500)
			expect(
				events
					.filter((event) => event.eventType === "node:error")
					.map((event) => (event.payload as { error: string }).error),
			).toEqual([diagnostic])
			expect(events.filter((event) => event.eventType === "run_error")).toHaveLength(0)
			expect(app.getPlaybookRun(id)?.status).toBe("failed")
		})
	} finally {
		rmSync(root, { recursive: true, force: true })
	}
})

it("continues native execution and retains its guard after replacing Core", async () => {
	const root = mkdtempSync(join(tmpdir(), "clara-native-data-recovery-")),
		app = nativeRuntime,
		abort = new AbortController(),
		book: PlaybookDefinition = {
			id: "native-data-recovery",
			name: "Data recovery",
			enabled: false,
			schedule: null,
			cwd: root,
			steps: [
				{ id: "first", type: "shell", config: { command: "printf 'once\\n' >> effect.log; printf hello" } },
				{ id: "second", type: "shell", config: { command: "printf '%s' '{{first.output}} done'" } },
			],
		}
	let guardToken: number | undefined
	let replacement: ReturnType<typeof restartTestCoreOwner> | undefined
	try {
		await runWithUserContext("user-1", async () => {
			const id = randomUUID()
			guardToken = executionEffect<{ token: number }>("playbookGuard", {
				op: "acquire",
				playbookId: book.id,
				run: { source: "manual", runId: id },
			}).token
			await publishRuntimeOperations([
				{
					method: "enqueueWorkItem",
					args: [{ id: "saved", playbookId: book.id, scheduleId: "manual", runAsUserId: "user-1" }],
				},
			])
			await publishRuntimeOperations([
				{
					method: "createPlaybookRun",
					args: [{ id, playbookId: book.id, mode: "manual", runAsUserId: "user-1" }],
				},
			])
			let killed = false
			await expect(
				runRegistered(
					id,
					book,
					{
						llmBaseUrl: "http://127.0.0.1:1/v1",
						llmApiKey: "",
						defaultModel: "unused",
						contextSize: 0,
						workspace: root,
						mcpServers: [],
					},
					{ abort },
					(line) => {
						if (!line.startsWith("data: ")) return
						const event = JSON.parse(line.slice(6)) as { type: string; id?: string; output?: string }
						expect(event.type).not.toBe("node:error")
						if (event.type !== "node:complete") return
						if (event.id === "first" && !killed) {
							replacement = restartTestCoreOwner("SIGKILL")
							killed = true
						}
					},
					{ durablePlaybookRunId: id, ignoreAgentIdle: true },
				),
			).resolves.toBe("done")
			expect(killed).toBe(true)
			const replaced = await replacement!
			expect(replaced.after).not.toBe(replaced.before)
			const replay = executionEffect<{ stream: { events: string[] } }>("contextProvider", {
				provider: "playbook-stream",
				id,
			})
			const complete = replay.stream.events
				.map((line) => JSON.parse(line.slice(6)) as { type: string; output?: string })
				.filter((event) => event.type === "node:complete")
				.map((event) => event.output)
			expect(complete).toEqual(["hello", "hello done"])
			expect(readFileSync(join(root, "effect.log"), "utf8")).toBe("once\n")
			expect(app.getWorkItem("saved")?.id).toBe("saved")
			expect(app.getPlaybookRun(id)?.status).toBe("succeeded")
			expect(
				executionEffect<{ active: { runId: string } }>("playbookGuard", {
					op: "acquire",
					playbookId: book.id,
					run: { source: "queued", runId: "duplicate" },
				}).active.runId,
			).toBe(id)
		})
	} finally {
		if (guardToken !== undefined) executionEffect("playbookGuard", { op: "release", token: guardToken })
		rmSync(root, { recursive: true, force: true })
	}
}, 15000)

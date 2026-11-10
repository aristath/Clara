import { existsSync, readFileSync, mkdirSync, renameSync, rmSync } from "node:fs"
import { join } from "node:path"
import { beforeEach, expect, it, vi } from "vitest"
import { CLARA_DIR, PLAYBOOKS_DIR } from "../core/paths"
import { ensureUserFolderCopy, deleteFolderPlaybookFile, writeFolderPlaybookFile } from "../playbooks/folder-files"
import { playbookContentHash } from "../playbooks/hash"
import { getPlaybook, deletePlaybook } from "../playbooks/definitions"
import { enableTestCoreEffects, restartTestCoreOwner } from "../../../server/test-core-owner"
import { builtinToolDefinition } from "./native-registry"
import { getBuiltinToolDefinitions } from "./registry"
import { callTestTool } from "./native-tool-test-support"
import { settingsMutation } from "../core/settings-engine"
import { nativeRuntime } from "../../../server/native-playbook-test-support"

beforeEach(async () => {
	await settingsMutation("save-device", {
		value: {
			defaultModel: "controlled-no-model",
			llmBaseUrl: "http://127.0.0.1:1/v1",
			mcpServers: [],
			memoryContext: { enabled: false },
		},
	})
})

it("retains copied schema observations across actual Core loss and honors canonical deletion", async () => {
	const id = "generate-clara-video"
	ensureUserFolderCopy(id)
	const custom = {
		type: "function",
		function: {
			name: "generate_video",
			description: "Customized schema retained through source repair",
			parameters: { type: "object", properties: {} },
		},
	}
	writeFolderPlaybookFile(id, "tools.json", JSON.stringify({ generate_video: custom }))
	expect(builtinToolDefinition("generate_video")).toEqual(custom)
	const path = join(PLAYBOOKS_DIR, id, "tools.json")
	renameSync(path, path + ".held")
	try {
		await restartTestCoreOwner()
		expect(() => builtinToolDefinition("generate_video")).toThrow(/repair/)
		const names = getBuiltinToolDefinitions().map((tool) => (tool.type === "function" ? tool.function.name : ""))
		expect(names).not.toContain("generate_video")
		expect(names).toContain("read_file")
	} finally {
		renameSync(path + ".held", path)
	}
	expect(builtinToolDefinition("generate_video")).toEqual(custom)
	deleteFolderPlaybookFile(id, "tools.json")
	await restartTestCoreOwner()
	expect(builtinToolDefinition("generate_video")).not.toEqual(custom)
	expect(deletePlaybook(id)).toBe(true)
	await restartTestCoreOwner()
	expect(builtinToolDefinition("generate_video")).toMatchObject({
		type: "function",
		function: { name: "generate_video" },
	})
})

it("rejects replacement of an observed copied folder and recovers when the original returns", async () => {
	const id = "generate-clara-video"
	const path = ensureUserFolderCopy(id)
	const expected = builtinToolDefinition("generate_video")
	renameSync(path, path + ".held")
	mkdirSync(path)
	try {
		await restartTestCoreOwner()
		expect(() => builtinToolDefinition("generate_video")).toThrow(/changed|original/)
	} finally {
		rmSync(path, { recursive: true })
		renameSync(path + ".held", path)
	}
	expect(builtinToolDefinition("generate_video")).toEqual(expected)
	expect(deletePlaybook(id)).toBe(true)
})

it("keeps an admitted generation pending while its copied schema is repaired across Core loss", async () => {
	const { domainObservations } = await import("../core/domain-client")
	const id = "generate-clara-video"
	const directory = ensureUserFolderCopy(id)
	builtinToolDefinition("generate_video")
	writeFolderPlaybookFile(
		id,
		"playbook.js",
		'const fs=require("node:fs");fs.appendFileSync(playbook.dir+"/admitted","x");await finish({ok:true,text:"Recovered video"});',
	)
	await enableTestCoreEffects(CLARA_DIR)
	const path = join(directory, "tools.json")
	renameSync(path, path + ".held")
	let restored = false
	const running = callTestTool("generate_video", { prompt: "Keep this task" }, { signal: AbortSignal.timeout(10000) })
	void running.catch(() => undefined)
	try {
		await expect
			.poll(() => domainObservations().active.some((row) => row.stage === "invocation-prepare"), {
				timeout: 2000,
			})
			.toBe(true)
		expect(existsSync(join(directory, "admitted"))).toBe(false)
		await restartTestCoreOwner()
		expect(existsSync(join(directory, "admitted"))).toBe(false)
		renameSync(path + ".held", path)
		restored = true
		expect(await running).toMatchObject({ ok: true, text: "Recovered video" })
		expect(readFileSync(join(directory, "admitted"), "utf8")).toBe("x")
	} finally {
		if (!restored) renameSync(path + ".held", path)
		await running.catch(() => undefined)
		deletePlaybook(id)
	}
}, 15000)

it("hashes copied source files through the canonical owner and retains their observations", async () => {
	const id = "generate-clara-video"
	const directory = ensureUserFolderCopy(id)
	writeFolderPlaybookFile(id, "source-proof.mjs", "// Source hash proof\n")
	const definition = getPlaybook(id)!
	const expected = playbookContentHash(definition)
	const path = join(directory, "source-proof.mjs")
	renameSync(path, path + ".held")
	try {
		await restartTestCoreOwner()
		expect(() => playbookContentHash(definition)).toThrow(/source-proof\.mjs/)
	} finally {
		renameSync(path + ".held", path)
	}
	expect(playbookContentHash(definition)).toBe(expected)
	expect(deletePlaybook(id)).toBe(true)
})

it.each(["file", "folder"] as const)(
	"recovers an accepted canonical %s deletion after its reply and Core are lost",
	async (kind) => {
		const client = await import("../core/domain-client")
		const { GoTransportError } = await import("../core/go-engine")
		const { testCoreOwnerPID } = await import("../../../server/test-core-owner")
		const { openSync, closeSync, writeFileSync, mkdirSync: createDirectory } = await import("node:fs")
		const id = "generate-clara-video"
		const directory = ensureUserFolderCopy(id)
		builtinToolDefinition("generate_video")
		const target = kind === "file" ? join(directory, "tools.json") : directory
		const original = openSync(target, "r")
		const send = client.domainTransport
		let lost = false
		const spy = vi.spyOn(client, "domainTransport").mockImplementation(<T>(request: Record<string, unknown>): T => {
			const reply = send<T>(request)
			const first = reply as { next?: Record<string, unknown>; definitionSources?: unknown }
			if (first.next?.definitionPrepared && !lost) {
				// Execute the actual prepared publication, then discard its reply.
				// The caller retains only the PRE-publication native frame.
				const published = send<{ result?: { error?: unknown } }>({
					...first.next,
					definitionSources: first.definitionSources,
				})
				expect(published.result?.error).toBeUndefined()
				lost = true
				process.kill(testCoreOwnerPID(), "SIGKILL")
			}
			return reply
		})
		try {
			expect(() => (kind === "file" ? deleteFolderPlaybookFile(id, "tools.json") : deletePlaybook(id))).toThrow(
				GoTransportError,
			)
			spy.mockRestore()
			expect(lost).toBe(true)
			if (kind === "folder") {
				createDirectory(directory)
				writeFileSync(join(directory, "playbook.js"), "// Newer independent playbook\n")
			}
			const custom = {
				type: "function",
				function: {
					name: "generate_video",
					description: "Newer independent schema",
					parameters: { type: "object", properties: {} },
				},
			}
			writeFileSync(join(directory, "tools.json"), JSON.stringify({ generate_video: custom }))
			await restartTestCoreOwner()
			await expect
				.poll(
					() =>
						client
							.domainObservations()
							.active.filter((row) => row.domain === "playbook-definitions")
							.map((row) => ({ callId: row.callId, request: row.request, recovering: row.recovering })),
					{ timeout: 5000 },
				)
				.toEqual([])
			expect(builtinToolDefinition("generate_video")).toEqual(custom)
			expect(deletePlaybook(id)).toBe(true)
		} finally {
			spy.mockRestore()
			closeSync(original)
		}
	},
	10000,
)

it("retains actually hashed nested helpers with non-editor filenames across Core replacement", async () => {
	const { writeFileSync } = await import("node:fs")
	const id = "generate-clara-video"
	const directory = ensureUserFolderCopy(id)
	const nested = join(directory, "nested")
	mkdirSync(nested)
	const path = join(nested, "a helper.cjs")
	writeFileSync(path, "// Accepted nested helper\n")
	const definition = getPlaybook(id)!
	const expected = playbookContentHash(definition)
	renameSync(path, path + ".held")
	try {
		await restartTestCoreOwner()
		expect(() => playbookContentHash(definition)).toThrow(/a helper\.cjs/)
	} finally {
		renameSync(path + ".held", path)
	}
	expect(playbookContentHash(definition)).toBe(expected)
	expect(deletePlaybook(id)).toBe(true)
})

it("restores copied-source guards before a private path-preparation request after Core loss", async () => {
	const { expandToolArguments } = await import("./argument-paths")
	const id = "generate-clara-video"
	const directory = ensureUserFolderCopy(id)
	writeFolderPlaybookFile(
		id,
		"playbook.json",
		JSON.stringify({ name: "Custom path metadata", verbatimInputs: ["custom"] }),
	)
	const args = { playbook_id: id, inputs: { custom: "~/literal custom input" } }
	expect(expandToolArguments("run_playbook", args, "/tmp")).toEqual(args)
	const held = join(PLAYBOOKS_DIR, ".held-path-source")
	renameSync(directory, held)
	try {
		await restartTestCoreOwner()
		expect(() => expandToolArguments("run_playbook", args, "/tmp")).toThrow()
	} finally {
		renameSync(held, directory)
	}
	expect(expandToolArguments("run_playbook", args, "/tmp")).toEqual(args)
	expect(deletePlaybook(id)).toBe(true)
})

it("retains a named manual run while its copied metadata is unavailable", async () => {
	const { domainObservations } = await import("../core/domain-client")
	const id = "generate-clara-video"
	const directory = ensureUserFolderCopy(id)
	writeFolderPlaybookFile(
		id,
		"playbook.json",
		JSON.stringify({ name: "Custom pending workflow", verbatimInputs: ["custom"] }),
	)
	writeFolderPlaybookFile(
		id,
		"playbook.js",
		'const fs=require("node:fs");fs.appendFileSync(playbook.dir+"/admitted","x");await finish({ok:true,text:"Recovered manual"});',
	)
	await enableTestCoreEffects(CLARA_DIR)
	const held = join(PLAYBOOKS_DIR, ".held-run-source")
	renameSync(directory, held)
	let restored = false
	const running = callTestTool(
		"run_playbook",
		{ playbook_id: "Custom pending workflow", inputs: { custom: "~/literal custom input" } },
		{ signal: AbortSignal.timeout(10000) },
	)
	void running.catch(() => undefined)
	try {
		await expect
			.poll(
				() =>
					domainObservations().active.some(
						(row) => row.stage === "paths" || row.stage === "playbook-tool-prepare",
					),
				{ timeout: 2000 },
			)
			.toBe(true)
		expect(existsSync(join(held, "admitted"))).toBe(false)
		await restartTestCoreOwner()
		renameSync(held, directory)
		restored = true
		const result = await running
		expect(result).toMatchObject({ ok: true, data: { status: "succeeded" } })
		expect(readFileSync(join(directory, "admitted"), "utf8")).toBe("x")
		if (!result || typeof result === "string") throw new Error("Expected a structured run result")
		expect(nativeRuntime.getPlaybookRun(String(result.data?.runId))).toMatchObject({
			playbookId: id,
			inputs: { custom: "~/literal custom input" },
			status: "succeeded",
		})
	} finally {
		if (!restored) renameSync(held, directory)
		await running.catch(() => undefined)
		deletePlaybook(id)
	}
}, 15000)

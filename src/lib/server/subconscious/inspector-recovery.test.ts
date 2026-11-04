import { afterAll, beforeAll, expect, it } from "vitest"
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { spawnSync } from "node:child_process"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { build } from "vite"

const root = mkdtempSync(join(tmpdir(), "clara-inspector-process-"))
const fixture = JSON.parse(
	readFileSync(resolve("packages/conversations/testdata/inspector-predecessor.json"), "utf8"),
) as {
	states: Record<string, Record<string, string>>
	cases: {
		name: string
		state: string
		unlocked: Record<string, string[]>
		value?: { jobs?: { id: string }[]; messages?: { state: string }[] }
	}[]
}
beforeAll(async () => {
	for (const name of ["scripts", ".bin", "home"]) mkdirSync(join(root, name))
	for (const name of ["data", "node_modules"]) symlinkSync(resolve(name), join(root, name), "dir")
	copyFileSync(resolve("package.json"), join(root, "package.json"))
	symlinkSync(resolve(".bin/conversations"), join(root, ".bin/conversations"))
	const control = JSON.stringify(join(root, "fault.json")),
		marker = JSON.stringify(join(root, "fault-fired.json"))
	const worker =
		'import {existsSync,readFileSync,writeFileSync} from "node:fs"\n' +
		readFileSync(resolve("scripts/go-engine-worker.mjs"), "utf8")
			.replace(
				'else child.stdin.write(request.input + "\\n")',
				`else {
 const frame=JSON.parse(request.input),fault=existsSync(${control})?JSON.parse(readFileSync(${control},"utf8")):null
 if(frame.action==="inspect"&&frame.command==="detail"&&fault?.stage==="before"&&!existsSync(${marker})){
  writeFileSync(${marker},JSON.stringify({pid:child.pid,stage:"before"}));child.kill("SIGKILL")
 }else child.stdin.write(request.input+"\\n")
}`,
			)
			.replace(
				'finish({ output: chunks.join("") })',
				`const output=chunks.join("")
 const frame=JSON.parse(pending[0].input),fault=existsSync(${control})?JSON.parse(readFileSync(${control},"utf8")):null
 if(frame.action==="inspect"&&frame.command==="detail"&&fault?.stage==="after"&&!existsSync(${marker})){
  writeFileSync(${marker},JSON.stringify({pid:child.pid,stage:"after",output}));child.kill("SIGKILL")
 }else finish({output})`,
			)
	writeFileSync(join(root, "scripts/go-engine-worker.mjs"), worker)
	const entry = join(root, "entry.mjs")
	writeFileSync(
		entry,
		`
 import assert from "node:assert/strict"
 import {readFileSync,writeFileSync} from "node:fs"
 import {inspectorDetail,inspectorContext} from ${JSON.stringify(resolve("src/lib/server/subconscious/inspector.ts"))}
 import {unlockSession} from ${JSON.stringify(resolve("src/lib/server/chat/privacy.ts"))}
 import {FileChatStore,chatsDirectory} from ${JSON.stringify(resolve("src/lib/server/chat/file-store.ts"))}
 import {runWithUserContext} from ${JSON.stringify(resolve("src/lib/server/core/users.ts"))}
 globalThis.fetch=()=>{throw new Error("Inspection attempted network/model work")}
 if(process.argv[2]==="unlock-crash")runWithUserContext("clara",()=>assert.equal(unlockSession("thought","capture-secret",new FileChatStore(chatsDirectory("clara"),"clara",false)),"ok"))
 if(process.argv[2]==="locked"){
  for(const id of ["thought","worker"])assert.throws(()=>inspectorDetail(id),error=>error.status===423)
 }else{
 const value=inspectorDetail("thought")
 assert.equal(value.session.id,"thought")
 assert.equal(inspectorContext("thought").snapshot,null)
 writeFileSync(${JSON.stringify(join(root, "output.json"))},JSON.stringify(value))
 if(["crash","unlock-crash"].includes(process.argv[2]))process.kill(process.pid,"SIGKILL")
 }
 console.log("read-only-inspection")
 `,
	)
	writeFileSync(
		join(root, "loader.mjs"),
		`import os from "node:os";import{syncBuiltinESMExports}from"node:module";os.homedir=()=>${JSON.stringify(join(root, "home"))};syncBuiltinESMExports();`,
	)
	await build({
		configFile: false,
		logLevel: "silent",
		resolve: {
			alias: [
				{ find: "$lib", replacement: resolve("src/lib") },
				{ find: /^@clara\/shared$/, replacement: resolve("packages/clara-shared/src/index.ts") },
			],
		},
		build: {
			outDir: join(root, ".bin/probe"),
			minify: false,
			lib: { entry, formats: ["es"], fileName: "probe" },
			rollupOptions: {
				external: (id) =>
					id.startsWith("node:") ||
					(!id.startsWith(".") &&
						!id.startsWith("/") &&
						!id.startsWith("file:") &&
						!id.startsWith("$lib/") &&
						!id.startsWith("\0")),
			},
		},
	})
}, 15000)
afterAll(() => rmSync(root, { recursive: true, force: true }))
function seed(state: string) {
	const users = join(root, "home/.clara/users")
	rmSync(users, { recursive: true, force: true })
	const files = fixture.states[state]
	for (const [path, body] of Object.entries(files)) {
		const file = join(users, path)
		mkdirSync(resolve(file, ".."), { recursive: true })
		writeFileSync(file, Buffer.from(body, "base64"))
	}
	return () => {
		for (const [path, body] of Object.entries(files))
			expect(readFileSync(join(users, path)).toString("base64")).toBe(body)
	}
}
function run(phase = "inspect") {
	const result = spawnSync(
		process.execPath,
		["--import", join(root, "loader.mjs"), join(root, ".bin/probe/probe.js"), phase],
		{ encoding: "utf8", timeout: 15000, cwd: root },
	)
	expect(result.error).toBeUndefined()
	if (phase.endsWith("crash")) expect(result.signal, result.stderr).toBe("SIGKILL")
	else {
		expect(result.status, result.stderr).toBe(0)
		expect(result.stdout.trim()).toBe("read-only-inspection")
	}
}
it.each(["before", "after"])(
	"retries only the read after actual native worker loss %s its reply",
	(stage) => {
		const row = fixture.cases.find((row) => row.name === "detail" && row.value?.jobs?.length)!
		const unchanged = seed(row.state)
		rmSync(join(root, "fault-fired.json"), { force: true })
		writeFileSync(join(root, "fault.json"), JSON.stringify({ stage }))
		run()
		unchanged()
		const marker = JSON.parse(readFileSync(join(root, "fault-fired.json"), "utf8")) as {
			stage: string
			pid: number
			output?: string
		}
		expect(marker.stage).toBe(stage)
		expect(marker.pid).toBeGreaterThan(0)
		if (stage === "after") expect((JSON.parse(marker.output!) as { error?: unknown }).error).toBeUndefined()
		expect(JSON.parse(readFileSync(join(root, "output.json"), "utf8"))).toEqual(row.value)
		rmSync(join(root, "fault.json"))
		rmSync(join(root, "fault-fired.json"))
	},
	20000,
)
it("a new owning process inspects accepted streaming history without recovering or rewriting it", () => {
	const row = fixture.cases.find(
		(row) => row.name === "detail" && row.value?.messages?.some((message) => message.state === "streaming"),
	)!
	const unchanged = seed(row.state)
	run("crash")
	unchanged()
	run()
	unchanged()
	expect(JSON.parse(readFileSync(join(root, "output.json"), "utf8"))).toEqual(row.value)
}, 20000)

it("owning-process restart clears unlock grants while preserving private history", () => {
	const row = fixture.cases.find(
		(row) => row.name === "detail" && row.value && row.unlocked.clara?.includes("thought"),
	)!
	seed(row.state)
	run("unlock-crash")
	const paths = Object.keys(fixture.states[row.state]).map((path) => join(root, "home/.clara/users", path))
	const bytes = paths.map((path) => readFileSync(path).toString("base64"))
	run("locked")
	expect(paths.map((path) => readFileSync(path).toString("base64"))).toEqual(bytes)
}, 20000)

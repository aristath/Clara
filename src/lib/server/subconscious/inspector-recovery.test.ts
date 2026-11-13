import { afterAll, beforeAll, expect, it } from "vitest"
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { restartTestCoreOwner, restartTestNativeOwner } from "../../../server/test-core-owner"
import { conversationProcessSource, runConversationProcess } from "../../../server/test-conversation-process"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { build } from "vite"

const root = mkdtempSync(join(tmpdir(), "clara-inspector-process-"))
let installation = root,
	installationIndex = 0
import { serializeMarkdownChat, type FileChatMetadata } from "../chat/markdown"
let seededPaths: string[] = []
beforeAll(async () => {
	for (const name of ["scripts", ".bin", "home"]) mkdirSync(join(root, name))
	for (const name of ["data", "node_modules"]) symlinkSync(resolve(name), join(root, name), "dir")
	copyFileSync(resolve("package.json"), join(root, "package.json"))

	const entry = join(root, "entry.mjs")
	writeFileSync(
		entry,
		`
 import assert from "node:assert/strict"
 import {readFileSync,writeFileSync} from "node:fs"
 import {registerExecutionHost} from ${JSON.stringify(resolve("src/lib/server/core/domain-client.ts"))}
 registerExecutionHost()
 import {inspectorDetail,inspectorContext} from ${JSON.stringify(resolve("src/lib/server/subconscious/inspector.ts"))}
 import {unlockSession,markSessionPrivate} from ${JSON.stringify(resolve("src/lib/server/chat/privacy.ts"))}
 import {FileChatStore,chatsDirectory} from ${JSON.stringify(resolve("src/lib/server/chat/file-store.ts"))}
 import {runWithUserContext} from ${JSON.stringify(resolve("src/lib/server/core/users.ts"))}
 globalThis.fetch=()=>{throw new Error("Inspection attempted network/model work")}
 if(process.argv[2]==="prepare-private")runWithUserContext("clara",()=>markSessionPrivate("thought","test-secret",new FileChatStore(chatsDirectory("clara"),"clara",false)))
 if(process.argv[2]==="unlock-crash")runWithUserContext("clara",()=>assert.equal(unlockSession("thought","test-secret",new FileChatStore(chatsDirectory("clara"),"clara",false)),"ok"))
 if(process.argv[2]==="prepare-private"){}else if(process.argv[2]==="locked"){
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
				{ find: /^@clara\/shared$/, replacement: resolve("apps/clara-ui/src/browser/index.js") },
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
async function seed(state: string) {
	installation = join(root, `installation-${installationIndex++}`)
	const users = join(installation, "home/.clara/users")
	const metadata = (id: string, meta: Record<string, unknown>): FileChatMetadata => ({
		format: 2,
		id,
		name: id,
		name_source: "manual",
		created_at: 1000,
		updated_at: 1000,
		agent_id: null,
		archived_at: null,
		meta,
	})
	const system = { kind: "inner_thought", ownerUserId: "clara" }
	const files: Record<string, string> = {
		"clara/chats/thought.md": serializeMarkdownChat({
			metadata: metadata("thought", {
				system,
				innerThought: { status: "active", source: { userId: "user-1", sessionId: "source", messageId: 1 } },
			}),
			messages: [
				{
					id: 1,
					session_id: "thought",
					role: "assistant",
					content: { version: 1, parts: [{ type: "text", text: "Accepted private reflection" }] },
					state: state === "streaming" ? "streaming" : "final",
					created_at: 1000,
				},
			],
		}),
		"clara/chats/worker.md": serializeMarkdownChat({
			metadata: metadata("worker", {
				system: {
					kind: "worker",
					ownerUserId: "clara",
					jobId: "job",
					parentSessionId: "thought",
					profile: "inner_thought",
				},
			}),
			messages: [],
		}),
		"user-1/chats/source.md": serializeMarkdownChat({ metadata: metadata("source", {}), messages: [] }),
	}
	for (const [path, body] of Object.entries(files)) {
		const file = join(users, path)
		mkdirSync(resolve(file, ".."), { recursive: true })
		writeFileSync(file, body)
	}
	seededPaths = Object.keys(files).map((path) => join(users, path))
	// Independent installations need fresh roots: the surviving native owner
	// must retain positive guards across Core and child-process replacement.
	await prepareInstallation()
	await restartTestCoreOwner()
	if (state === "private") await run("prepare-private")
	const before = seededPaths.map((path) => readFileSync(path).toString("base64"))
	return () => expect(seededPaths.map((path) => readFileSync(path).toString("base64"))).toEqual(before)
}
async function prepareInstallation() {
	await conversationProcessSource(installation)
	copyFileSync(join(installation, "scripts/core-owner-client.mjs"), join(root, "scripts/core-owner-client.mjs"))
	writeFileSync(
		join(root, "loader.mjs"),
		`import os from "node:os";import{syncBuiltinESMExports}from"node:module";os.homedir=()=>${JSON.stringify(join(installation, "home"))};syncBuiltinESMExports();`,
	)
}
async function run(phase = "inspect") {
	await prepareInstallation()
	const result = await runConversationProcess(
		installation,
		["--import", join(root, "loader.mjs"), join(root, ".bin/probe/probe.js"), phase],
		root,
	)
	if (phase.endsWith("crash")) expect(result.signal, result.stderr).toBe("SIGKILL")
	else {
		expect(result.status, result.stderr).toBe(0)
		expect(result.stdout.trim()).toBe("read-only-inspection")
	}
}
it.each(["before", "after"])(
	"retries only the read after actual native worker loss %s its reply",
	async (stage) => {
		const unchanged = await seed("accepted")
		rmSync(join(installation, "published.json"), { force: true })
		writeFileSync(
			join(installation, "fault.json"),
			JSON.stringify({ phase: stage, action: "inspect", command: "detail" }),
		)
		await run()
		unchanged()
		const marker = JSON.parse(readFileSync(join(installation, "published.json"), "utf8")) as {
			stage: string
			pid: number
			output?: string
		}
		expect(marker.stage).toBe(stage)
		expect(marker.pid).toBeGreaterThan(0)
		if (stage === "after") expect((JSON.parse(marker.output!) as { error?: unknown }).error).toBeUndefined()
		expect(JSON.parse(readFileSync(join(root, "output.json"), "utf8"))).toMatchObject({
			session: { id: "thought" },
			messages: [{ state: "final" }],
		})
		rmSync(join(installation, "fault.json"))
		rmSync(join(installation, "published.json"))
	},
	20000,
)
it("a new owning process inspects accepted streaming history without recovering or rewriting it", async () => {
	const unchanged = await seed("streaming")
	await run("crash")
	unchanged()
	await run()
	unchanged()
	expect(JSON.parse(readFileSync(join(root, "output.json"), "utf8"))).toMatchObject({
		session: { id: "thought" },
		messages: [{ state: "streaming" }],
	})
}, 20000)

it("owning-process restart clears unlock grants while preserving private history", async () => {
	await seed("private")
	await run("unlock-crash")
	const paths = seededPaths
	const bytes = paths.map((path) => readFileSync(path).toString("base64"))
	// The probe is now a client. Grants belong to the retained native execution
	// lifetime, so replace that actual owner before checking their invalidation.
	await restartTestNativeOwner()
	await run("locked")
	expect(paths.map((path) => readFileSync(path).toString("base64"))).toEqual(bytes)
}, 20000)

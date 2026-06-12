import { execFile } from "node:child_process"
import { createHash } from "node:crypto"
import { mkdirSync, mkdtempSync, rmSync } from "node:fs"
import { createServer, type Server } from "node:http"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { promisify } from "node:util"
import { afterEach, describe, expect, it } from "vitest"
import { createSessionsDb } from "../core/user-db"

const execFileAsync = promisify(execFile)
const tempDirs: string[] = []
const servers: Server[] = []

afterEach(() => {
	for (const server of servers.splice(0)) server.close()
	for (const dir of tempDirs.splice(0)) {
		rmSync(dir, { recursive: true, force: true })
	}
})

describe("index-chat-embeddings script", () => {
	it("defaults to CLARA_USER_ID for single-user indexing", async () => {
		const root = mkdtempSync(join(tmpdir(), "clara-chat-index-"))
		tempDirs.push(root)
		mkdirSync(join(root, "users", "user-2"), { recursive: true })

		const { stdout, stderr } = await execFileAsync(
			process.execPath,
			[resolve("scripts/index-chat-embeddings.mjs"), "--limit", "1"],
			{
				cwd: process.cwd(),
				env: {
					...process.env,
					CLARA_DIR: root,
					CLARA_USER_ID: "user-2",
					CLARA_USER: "",
				},
			},
		)

		expect(stderr).toContain("[user-2] skipped:")
		expect(stderr).not.toContain("[user-1] skipped:")
		expect(stdout.trim()).toBe("Done. indexed=0 skipped=0")
	})

	it("reindexes existing rows when the configured dimensions change", async () => {
		const root = mkdtempSync(join(tmpdir(), "clara-chat-index-"))
		tempDirs.push(root)
		const userDir = join(root, "users", "user-2")
		mkdirSync(userDir, { recursive: true })
		const dbPath = join(userDir, ".sessions.sqlite")
		const { db, stmts } = createSessionsDb(dbPath)
		const now = Date.now()
		const content = "yellow curtains in the living room"
		stmts.insertSession.run("s1", "Embedding dimensions", now, now, null)
		const message = stmts.insertMessage.run("s1", "user", content, now)
		const oneDimensional = Buffer.alloc(4)
		oneDimensional.writeFloatLE(1, 0)
		stmts.upsertMessageEmbedding.run(
			message.lastInsertRowid,
			"test-model",
			1,
			oneDimensional,
			createHash("sha256").update(content).digest("hex"),
			now,
		)
		db.close()
		const { server, baseUrl } = await startEmbeddingServer()
		servers.push(server)

		const { stdout } = await execFileAsync(
			process.execPath,
			[
				resolve("scripts/index-chat-embeddings.mjs"),
				"--user",
				"user-2",
				"--limit",
				"1",
				"--base-url",
				baseUrl,
				"--api-key",
				"local",
				"--model",
				"test-model",
				"--dimensions",
				"2",
			],
			{
				cwd: process.cwd(),
				env: {
					...process.env,
					CLARA_DIR: root,
				},
			},
		)
		const verified = createSessionsDb(dbPath)
		const rows = verified.stmts.listSearchableMessageEmbeddings.all(10) as { dim: number }[]
		verified.db.close()

		expect(stdout).toContain("[user-2] indexed 1/1")
		expect(rows[0].dim).toBe(2)
	})

	it("keeps scanning past already-indexed recent rows to fill the requested limit", async () => {
		const root = mkdtempSync(join(tmpdir(), "clara-chat-index-"))
		tempDirs.push(root)
		const userDir = join(root, "users", "user-2")
		mkdirSync(userDir, { recursive: true })
		const dbPath = join(userDir, ".sessions.sqlite")
		const { db, stmts } = createSessionsDb(dbPath)
		const now = Date.now()
		stmts.insertSession.run("s1", "Embedding backlog", now, now, null)
		const oldMessage = stmts.insertMessage.run("s1", "user", "yellow curtains still need indexing", now)
		const indexedOne = stmts.insertMessage.run("s1", "user", "newer indexed coffee note", now + 1)
		const indexedTwo = stmts.insertMessage.run("s1", "user", "newest indexed weather note", now + 2)
		for (const [id, text] of [
			[indexedOne.lastInsertRowid, "newer indexed coffee note"],
			[indexedTwo.lastInsertRowid, "newest indexed weather note"],
		] as const) {
			const vector = Buffer.alloc(8)
			vector.writeFloatLE(1, 0)
			vector.writeFloatLE(0, 4)
			stmts.upsertMessageEmbedding.run(
				id,
				"test-model",
				2,
				vector,
				createHash("sha256").update(text).digest("hex"),
				now,
			)
		}
		db.close()
		const { server, baseUrl } = await startEmbeddingServer()
		servers.push(server)

		const { stdout } = await execFileAsync(
			process.execPath,
			[
				resolve("scripts/index-chat-embeddings.mjs"),
				"--user",
				"user-2",
				"--limit",
				"1",
				"--base-url",
				baseUrl,
				"--api-key",
				"local",
				"--model",
				"test-model",
				"--dimensions",
				"2",
			],
			{
				cwd: process.cwd(),
				env: {
					...process.env,
					CLARA_DIR: root,
				},
			},
		)
		const verified = createSessionsDb(dbPath)
		const rows = verified.stmts.listSearchableMessageEmbeddings.all(10) as { id: number }[]
		verified.db.close()

		expect(stdout).toContain("[user-2] indexed 1/1")
		expect(rows.map((row) => row.id)).toContain(Number(oldMessage.lastInsertRowid))
	})
})

async function startEmbeddingServer(): Promise<{ server: Server; baseUrl: string }> {
	const server = createServer((request, response) => {
		let raw = ""
		request.setEncoding("utf8")
		request.on("data", (chunk) => {
			raw += chunk
		})
		request.on("end", () => {
			const body = JSON.parse(raw || "{}") as { input?: string | string[]; dimensions?: number }
			const inputs = Array.isArray(body.input) ? body.input : [body.input ?? ""]
			const dimensions = body.dimensions ?? 2
			response.setHeader("content-type", "application/json")
			response.end(
				JSON.stringify({
					data: inputs.map(() => ({
						embedding: Array.from({ length: dimensions }, (_value, index) => index + 1),
					})),
				}),
			)
		})
	})
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
	const address = server.address()
	if (!address || typeof address === "string") throw new Error("Embedding server did not bind to a TCP port")
	return { server, baseUrl: `http://127.0.0.1:${address.port}/v1` }
}

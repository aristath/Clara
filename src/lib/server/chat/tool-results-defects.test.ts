import { expect, it } from "vitest"
import { readFileSync, writeFileSync } from "node:fs"
import { createHash } from "node:crypto"
import { stripTypeScriptTypes } from "node:module"
import { compileFunction } from "node:vm"
import { chatStore } from "./file-store"
import { runWithUserContext, userDataDir } from "../core/users"
import { join } from "node:path"
import { ToolJobStore } from "../tools/jobs/store"
import { closeJobFiles } from "../tools/jobs/files"
import { fixtureSession, fixtureMessage, readCheckpointRecord, removeCheckpointRecord } from "./file-test-support"
import { documentIndex } from "./document"
import { reuseAcceptedToolJob } from "./tool-checkpoints"
import { createToolCheckpoint, checkpointPage, pruneToolCheckpoints } from "./tool-result-test-support"
import { pageToolResult, readStoredToolResult } from "./tool-result-test-support"
import { materializeToolResult } from "./tool-result-test-support"
import { toolJobResumeMessages } from "./tool-job-failures"

const original = JSON.parse(
	readFileSync("packages/conversations/testdata/tool-results-defects-predecessor.json", "utf8"),
) as { predecessor: string; sources: Record<string, string> }

function predecessor<T>(name: string, bindings: Record<string, unknown> = {}): T {
	const source = stripTypeScriptTypes(original.sources[name].replace(/^export /gm, ""))
	const factory = compileFunction(source + `\nreturn ${name}`, Object.keys(bindings)) as (
		...values: unknown[]
	) => unknown
	return factory(...Object.values(bindings)) as T
}

function fixture(user: string) {
	const files = chatStore(),
		root = join(userDataDir(), "actions")
	fixtureSession(files, "chat")
	fixtureMessage(files, "chat", "assistant", "Accepted action source")
	const jobs = new ToolJobStore(root)
	const job = jobs.create({
		name: "fixture",
		callId: "accepted",
		args: { once: true },
		owner: { userId: user, sessionId: "chat", messageId: 1, runId: "accepted-run", workspace: "/fixture" },
		resources: [],
		dependencies: [],
	})
	jobs.finish(job.id, "succeeded", { ok: true, text: "Accepted result", data: { receipt: "one" } })
	return { files, jobs, job, root }
}

it("retains the exact original defect-reproduction sources", () => {
	expect(original.predecessor).toBe("f3db4f7ebef7e43d0af9423b4f595ca1fbc7d2cd")
	expect(
		createHash("sha256")
			.update(JSON.stringify(original, null, 2) + "\n")
			.digest("hex"),
	).toBe("d53aabcdda4e54d94b83808adb8c796196bd6570d548b9d4fbb38c4fa5a294be")
})

it("corrects original missing-job views, pruning and reuse without granting a new execution", () => {
	runWithUserContext("result-defect-missing", () => {
		const { files, jobs, job, root } = fixture("result-defect-missing")
		try {
			const id = createToolCheckpoint(jobs, [job.id], "chat", files.userId)
			files.update("chat", (chat) => {
				delete chat.actions?.[job.id]
				for (const message of chat.messages) delete message.actions?.[job.id]
			})
			closeJobFiles(root)
			const reopened = new ToolJobStore(root),
				saved = readFileSync(files.path("chat"), "utf8")
			const oldPage = predecessor<typeof checkpointPage>("checkpointPage", {
				MODEL_RESULT_BYTES: 12000,
				checkpointRecord: () => readCheckpointRecord(id, files.directory),
			})
			expect(oldPage(reopened, id, "chat")).toMatchObject({ total: 0, jobs: [] })
			const oldReuse = predecessor<typeof reuseAcceptedToolJob>("reuseAcceptedToolJob")
			expect(oldReuse(reopened, [job.id], "chat", files.userId, job.name, job.args)).toBeUndefined()
			const oldPrune = predecessor<typeof pruneToolCheckpoints>("pruneToolCheckpoints", {
				checkpointRecords: () =>
					Object.fromEntries(
						documentIndex(files.directory).flatMap((chat) => Object.entries(chat.state?.checkpoints ?? {})),
					),
				removeCheckpointRecord,
			})
			oldPrune(reopened, files.directory)
			expect(readCheckpointRecord(id, files.directory)).toBeNull()
			// Restore only this disposable fixture to the exact interrupted state.
			writeFileSync(files.path("chat"), saved)
			closeJobFiles(root)
			const cold = new ToolJobStore(root)
			const resumeSource = JSON.parse(
				readFileSync("packages/conversations/testdata/tool-results-resume-predecessor.json", "utf8"),
			) as { predecessor: string; source: string }
			expect(resumeSource.predecessor).toBe(original.predecessor)
			expect(
				createHash("sha256")
					.update(JSON.stringify(resumeSource, null, 2) + "\n")
					.digest("hex"),
			).toBe("67f9154f4890d77b1e376f717fcb8bc2ebbeb953544707378f8b6a262a8b641a")
			const resumeFactory = compileFunction(
				stripTypeScriptTypes(resumeSource.source.replace(/^export /gm, "")) + "\nreturn toolJobResumeMessages",
				["MODEL_RESULT_BYTES", "existingToolJobExecutor", "getToolJobStore"],
			) as (...bindings: unknown[]) => typeof toolJobResumeMessages
			const oldResume = resumeFactory(
				12000,
				() => undefined,
				() => cold,
			)
			expect(oldResume([job.id], "chat")).toEqual([])
			expect(() => toolJobResumeMessages([job.id], "chat")).toThrow("Accepted job unavailable")
			expect(() => checkpointPage(cold, id, "chat")).toThrow("Checkpoint job unavailable")
			expect(() => pruneToolCheckpoints(cold)).toThrow("Checkpoint job unavailable")
			expect(() => reuseAcceptedToolJob(cold, [job.id], "chat", files.userId, job.name, job.args)).toThrow(
				"Accepted job unavailable",
			)
			expect(readFileSync(files.path("chat"), "utf8")).toBe(saved)
		} finally {
			closeJobFiles(root)
		}
	})
})

it("preserves a corrupted saved output for repair instead of presenting it as the exact result", async () => {
	await runWithUserContext("result-defect-integrity", async () => {
		const { files, root } = fixture("result-defect-integrity")
		try {
			const saved = materializeToolResult(
				{ sessionId: "chat", toolCallId: "stored", result: "Original exact output" },
				{ maxInlineTokens: 0 },
			).file!
			files.update("chat", (chat) => {
				;(chat.state!.results![saved.id] as { content: string }).content = "Corrupted output"
			})
			const before = readFileSync(files.path("chat"), "utf8")
			const oldRead = predecessor<typeof readStoredToolResult>("readStoredToolResult", {
				MODEL_RESULT_BYTES: 12000,
				findToolResultRecord: () => files.read("chat")!.state!.results![saved.id],
				storedToolResultResponse: (resultId: string, content: string) => ({
					ok: true,
					text: content,
					data: { resultId },
				}),
			})
			expect((await oldRead(saved.id, "chat", undefined, files.directory)).text).toBe("Corrupted output")
			await expect(readStoredToolResult(saved.id, "chat", undefined, files.directory)).rejects.toThrow(
				"unreadable",
			)
			expect(readFileSync(files.path("chat"), "utf8")).toBe(before)
		} finally {
			closeJobFiles(root)
		}
	})
})

it("rejects a foreign user's result before returning any payload", async () => {
	await runWithUserContext("result-defect-owner", async () => {
		const { files, jobs, job, root } = fixture("foreign-user")
		try {
			const id = `job:${job.id}:result`
			const oldRead = predecessor<typeof readStoredToolResult>("readStoredToolResult", {
				MODEL_RESULT_BYTES: 12000,
				storedToolResultResponse: (
					resultId: string,
					content: string,
					offset: number,
					maximum: number,
					budget: number,
				) => {
					const page = pageToolResult(content, offset, maximum, budget)
					return { ok: true, text: page.text, data: { resultId, ...page.data } }
				},
			})
			expect((await oldRead(id, "chat", jobs, files.directory)).text).toContain("Accepted result")
			await expect(readStoredToolResult(id, "chat", jobs, files.directory)).rejects.toThrow("not available")
			expect(jobs.getResult(job.id)?.data).toEqual({ receipt: "one" })
		} finally {
			closeJobFiles(root)
		}
	})
})

it("reuses equivalent JSON arguments even when locale-equivalent keys were inserted in a different order", () => {
	runWithUserContext("result-defect-key-order", () => {
		const { jobs, root, files } = fixture("result-defect-key-order")
		try {
			const args = { é: "one", "e\u0301": "two" }
			const job = jobs.create({
				name: "unicode",
				callId: "unicode",
				args,
				owner: { userId: files.userId, sessionId: "chat", runId: "unicode", workspace: "/fixture" },
				resources: [],
				dependencies: [],
			})
			jobs.finish(job.id, "succeeded", { ok: true, text: "Already accepted" })
			const reordered = { "e\u0301": "two", é: "one" }
			const oldReuse = predecessor<typeof reuseAcceptedToolJob>("reuseAcceptedToolJob")
			expect(oldReuse(jobs, [job.id], "chat", files.userId, job.name, reordered)).toBeUndefined()
			expect(reuseAcceptedToolJob(jobs, [job.id], "chat", files.userId, job.name, reordered)).toMatchObject({
				ok: true,
				text: "Already accepted",
			})
		} finally {
			closeJobFiles(root)
		}
	})
})

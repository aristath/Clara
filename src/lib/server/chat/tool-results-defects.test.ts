import { expect, it } from "vitest"
import { readFileSync } from "node:fs"
import { chatStore } from "./file-store"
import { runWithUserContext, userDataDir } from "../core/users"
import { join } from "node:path"
import { ToolJobStore } from "../tools/jobs/store"
import { closeJobFiles } from "../tools/jobs/files"
import { fixtureSession, fixtureMessage } from "./file-test-support"
import { reuseAcceptedToolJob } from "./tool-checkpoints"
import { createToolCheckpoint, checkpointPage, pruneToolCheckpoints } from "./tool-result-test-support"
import { readStoredToolResult } from "./tool-result-test-support"
import { materializeToolResult } from "./tool-result-test-support"
import { toolJobResumeMessages } from "./tool-job-failures"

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

it("rejects missing-job views, pruning and reuse without granting a new execution", () => {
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
			const cold = reopened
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
			expect(reuseAcceptedToolJob(jobs, [job.id], "chat", files.userId, job.name, reordered)).toMatchObject({
				ok: true,
				text: "Already accepted",
			})
		} finally {
			closeJobFiles(root)
		}
	})
})

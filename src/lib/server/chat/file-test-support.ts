import { updateDocument, saveChatState, documentSnapshot, documentIndex } from "./document"
import { queueQuery, updateQueueRecord, type QueueRow } from "./queue-store"
import { conversationStateQuery } from "./state-engine.ts"
import type { FollowUp } from "./follow-up.test-support"
import { afterEach } from "vitest"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { closeJobFiles } from "../tools/jobs/files"
import { join, dirname } from "node:path"
import { normalizeContent, type MessageRole } from "../../../../apps/clara-ui/src/browser/index.js"
import { FileChatStore, fileSessionRecord } from "./file-store"
import { isInternalSessionMetadata } from "./internal-sessions"

const directories: string[] = []
afterEach(() => {
	for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true })
})
export function testChatFiles(): FileChatStore {
	const directory = mkdtempSync(join(tmpdir(), "clara-test-chats-"))
	directories.push(directory)
	return new FileChatStore(directory)
}
export function fixtureQueueRecord(input: Omit<QueueRow, "id">): QueueRow {
	const row = queueQuery<QueueRow>("accept", {
		sessionId: input.session_id,
		requestId: input.request_id,
		content: input.content,
		options: input.options,
		now: input.created_at,
	})
	if (input.status !== "queued" || input.message_id !== null || input.run_id !== null || input.error !== null)
		updateQueueRecord(row.id, input)
	return { ...input, id: row.id }
}
export function fixtureFollowUp(files: FileChatStore, value: FollowUp): void {
	saveChatState(files.directory, value.sessionId, "followUp", value)
}
export function fixtureSession(
	files: FileChatStore,
	id: string,
	name = id,
	created = 1,
	updated = created,
	agent: string | null = null,
): void {
	// Test fixtures deliberately reuse names; production keeps compact deleted receipts.
	if (documentSnapshot(files.directory, id)?.metadata.meta.deleted) {
		conversationStateQuery("queue", { command: "clear", directory: files.directory, sessionId: id })
		rmSync(files.path(id))
	}
	files.create({
		format: 2,
		id,
		name,
		name_source: "manual",
		created_at: created,
		updated_at: updated,
		agent_id: agent,
		archived_at: null,
		meta: {},
	})
}
export function fixtureMessage(
	files: FileChatStore,
	sessionId: string,
	role: MessageRole,
	content: unknown,
	now = 1,
	state: "final" | "streaming" = "final",
): number {
	// Seed historical rows without inventing a new append intent. In particular,
	// legacy queue recovery fixtures deliberately predate request receipts.
	const chat = files.read(sessionId)!,
		id = files.nextMessageId()
	chat.messages.push({
		id,
		session_id: sessionId,
		role,
		content: normalizeContent(content),
		created_at: now,
		state,
		finalized_at: state === "final" ? now : null,
	})
	chat.metadata.updated_at = now
	files.write(chat)
	return id
}
export function fixtureSessionChange(files: FileChatStore, id: string, changes: Record<string, unknown>): void {
	files.update(id, (chat) => {
		Object.assign(chat.metadata, changes)
	})
}
export function fixtureVisibleSessions(files: FileChatStore) {
	return files
		.list()
		.map(fileSessionRecord)
		.filter((row) => !row.archived_at && !isInternalSessionMetadata(row.meta))
}
export function fixtureRows(files: FileChatStore, id: string, includeStreaming = false) {
	return files.messages(id, { includeStreaming }).map((m) => ({ ...m, content: JSON.stringify(m.content) }))
}

export function fixtureAllRows(files: FileChatStore) {
	return files
		.list()
		.flatMap((chat) => chat.messages.map((message) => ({ ...message, content: JSON.stringify(message.content) })))
}

export function fixtureRunRecord(
	files: FileChatStore,
	id: string,
	title: string,
	refId: string | null,
	status: import("../observability/runs-view").RunViewStatus = "running",
	created = 1,
	updated = created,
): void {
	if (!refId) throw new Error("Fixture run requires an owner")
	updateDocument(files.directory, refId, (chat) => {
		;((chat.state ??= {}).runs ??= {})[id] = {
			id,
			kind: "chat",
			title,
			refId,
			status,
			summary: null,
			error: null,
			createdAt: created,
			updatedAt: updated,
			sequenceId: files.nextMessageId(),
		}
	})
}

export function resetTestChatFiles(files: FileChatStore): void {
	const jobs = join(dirname(files.directory), "actions")
	closeJobFiles(jobs)
	rmSync(jobs, { recursive: true, force: true })
	for (const chat of files.list()) files.delete(chat.metadata.id)
	for (const { id } of files.archiveEntries()) rmSync(files.path(id), { force: true })
	for (const name of [".runs", ".queue", ".live", ".message-sequence"])
		rmSync(join(files.directory, name), { recursive: true, force: true })
}

/** Inspect or seed historical checkpoint/result records without a production compatibility API. */
export function readCheckpointRecord(
	id: string,
	root: string,
): {
	session_id: string
	job_ids: string[]
	created_at: number
	presented: boolean
	versions?: Record<string, number[]>
} | null {
	return (
		(documentIndex(root)
			.flatMap((chat) => Object.entries(chat.state?.checkpoints ?? {}))
			.find(([key]) => key === id)?.[1] as ReturnType<typeof readCheckpointRecord>) ?? null
	)
}
export function removeCheckpointRecord(id: string, sessionId: string, root: string): void {
	updateDocument(root, sessionId, (chat) => {
		delete chat.state?.checkpoints?.[id]
	})
}
export function toolResultRecords(root: string): { content: string }[] {
	return documentIndex(root).flatMap((chat) => Object.values(chat.state?.results ?? {})) as { content: string }[]
}
export function readJobConsumption(id: string, root: string): number[] {
	const records = documentIndex(root).flatMap((chat) =>
		Object.keys(chat.state?.checkpoints ?? {}).map((key) => readCheckpointRecord(key, root)!),
	)
	return [...new Set(records.flatMap((record) => record.versions?.[id] ?? []))]
}

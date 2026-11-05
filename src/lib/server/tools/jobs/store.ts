import { jobFiles, type JobFiles } from "./files.ts"
import type { ToolResult } from "../types"
import type { ToolJob, ToolJobMetadata, JobStatus, JobSummary, FailureEvent } from "./model.ts"
export * from "./model.ts"

/** Existing synchronous interface over the Go action ledger. */
export class ToolJobStore {
	readonly files: JobFiles
	readonly root: string
	constructor(root: string) {
		this.root = root
		this.files = jobFiles(root)
	}
	onCompletion(id: string, listener: (job: ToolJob) => void): () => void {
		return this.files.onCompletion(id, listener)
	}
	getMetadata(id: string): ToolJobMetadata | null {
		return this.files.request("getMetadata", id)
	}
	getSummary(id: string): JobSummary | null {
		return this.files.request("getSummary", id)
	}
	getArguments(id: string): Record<string, unknown> | null {
		return this.files.request("getArguments", id)
	}
	getResult(id: string): ToolResult | null {
		return this.files.request("getResult", id)
	}
	get(id: string): ToolJob | null {
		return this.files.request("get", id)
	}
	listMetadata(statuses?: JobStatus[]): ToolJobMetadata[] {
		return this.files.request("listMetadata", statuses)
	}
	sessionJobs(sessionId: string): ToolJobMetadata[] {
		return this.files.request("sessionJobs", sessionId)
	}
	latestCall(callId: string, sessionId: string): ToolJobMetadata | undefined {
		return this.files.request<ToolJobMetadata | null>("latestCall", callId, sessionId) ?? undefined
	}
	recoveryJobs(runId: string, sessionId: string): Pick<ToolJob, "id" | "status" | "owner">[] {
		return this.files.request("recoveryJobs", runId, sessionId)
	}
	recoveryStatus(id: string): Pick<ToolJob, "status"> | undefined {
		return this.files.request<Pick<ToolJob, "status"> | null>("recoveryStatus", id) ?? undefined
	}
	list(statuses?: JobStatus[]): ToolJob[] {
		return this.files.request("list", statuses)
	}
	children(parentId: string, sessionId?: string, iteration?: number): ToolJob[] {
		return this.files.request("children", parentId, sessionId, iteration)
	}
	create(
		input: Omit<ToolJob, "id" | "status" | "result" | "external" | "createdAt" | "updatedAt" | "deliveredAt">,
	): ToolJob {
		return this.files.request("create", input)
	}
	assertNotAncestor(parentId: string | undefined, target: unknown): void {
		this.files.request("assertNotAncestor", parentId, target)
	}
	claim(id: string): boolean {
		return this.files.request("claim", id)
	}
	requestCancellation(id: string): void {
		this.files.request("requestCancellation", id)
	}
	requeue(id: string): void {
		this.files.request("requeue", id)
	}
	progress(id: string, result: ToolResult): void {
		this.files.request("progress", id, result)
	}
	pending(id: string, external: ToolJob["external"], result: ToolResult): void {
		this.files.request("pending", id, external, result)
	}
	finish(
		id: string,
		status: Extract<JobStatus, "succeeded" | "failed" | "cancelled" | "unknown">,
		result: ToolResult,
	): ToolJob {
		return this.files.request("finish", id, status, result)
	}
	complete(id: string, result: ToolResult): ToolJob {
		return this.files.request("complete", id, result)
	}
	undelivered(): ToolJobMetadata[] {
		return this.files.request("undelivered")
	}
	markDelivered(id: string): void {
		this.files.request("markDelivered", id)
	}
	removeFinished(id: string): void {
		this.files.request("removeFinished", id)
	}
	pruneFinished(): void {
		this.files.request("pruneFinished")
	}
	failures(sessionId?: string): FailureEvent[] {
		return this.files.request("failures", sessionId)
	}
	hasUnfinishedEvents(sessionId: string): boolean {
		return this.files.request("hasUnfinishedEvents", sessionId)
	}
	claimFailures(sessionId: string, runId: string, ids?: number[]): FailureEvent[] {
		return this.files.request("claimFailures", sessionId, runId, ids)
	}
	ackFailures(ids: number[], runId: string): void {
		this.files.request("ackFailures", ids, runId)
	}
	dismissFailure(id: number): void {
		this.files.request("dismissFailure", id)
	}
	recoverFailures(): void {
		this.files.request("recoverFailures")
	}
	enqueueResume(id: string): void {
		this.files.request("enqueueResume", id)
	}
	releaseFailures(runId: string): void {
		this.files.request("releaseFailures", runId)
	}
	readCheckpoint<T>(id: string, path: string): T | null {
		return this.files.request("readCheckpoint", id, path)
	}
	saveCheckpoint(id: string, writes: Record<string, unknown>): void {
		this.files.request("saveCheckpoint", id, writes)
	}
}

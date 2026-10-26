import { randomUUID } from "node:crypto"
import { jobFiles, type JobFiles } from "./files.ts"
import { JobStorageError, object } from "./records.ts"
import {
	terminalJobStatuses,
	COMPLETION_NOTICE,
	type ToolJob,
	type ToolJobMetadata,
	type JobStatus,
	type JobRecord,
	type JobSummary,
	type FailureEvent,
	type FailureRecord,
} from "./model.ts"
import type { ToolResult } from "../types"
export * from "./model.ts"

export function jobSummary(args: Record<string, unknown>, result: ToolResult | null): JobSummary {
	const short = (value: unknown, limit: number) =>
		typeof value === "string" ? [...value].slice(0, limit).join("") : null
	return {
		argumentsPreview: JSON.stringify(args).slice(0, 160),
		outcomePreview: short(result?.text, 256),
		ok: result?.ok ?? null,
		filename: short(args.filename, 200),
		path: short(args.path, 512),
		assetIds: (result?.attachments ?? [])
			.filter((ref) => !ref.speech)
			.slice(0, 8)
			.map((ref) => ref.assetId.slice(0, 200)),
		artifacts: (result?.artifacts ?? []).slice(0, 8).map((ref) => ({
			id: short(ref.id, 200) ?? undefined,
			path: short(ref.path, 512) ?? undefined,
			url: short(ref.url, 512) ?? undefined,
		})),
	}
}
interface CallOutcome {
	id: string
	callId: string
	name: string
	runId: string
	sessionId?: string
	iteration?: number
	args: Record<string, unknown>
	result: ToolResult | null
	status: JobStatus
	at: number
}
function metadata(record: JobRecord): ToolJobMetadata {
	const {
		revision: _revision,
		order: _order,
		callKey: _key,
		resultRevision: _resultRevision,
		summary: _summary,
		event: _event,
		comicTimestamps: _comicTimestamps,
		callOutcomeIds: _callOutcomeIds,
		...meta
	} = record
	return structuredClone(meta)
}
/** File-owned ledger and per-job failure/resume delivery state; no runtime SQLite access. */
export class ToolJobStore {
	readonly files: JobFiles
	readonly root: string
	constructor(root: string, legacySources: string[] = []) {
		this.root = root
		this.files = jobFiles(root, legacySources)
	}
	private callOutcomes(parentId: string): CallOutcome[] {
		return (this.files.read(parentId, "call-results.json")?.value as CallOutcome[] | undefined) ?? []
	}
	private completedCalls(parentId?: string): ToolJob[] {
		const parents = parentId
			? [this.files.get(parentId)].filter((row) => row !== null)
			: this.files.list(["queued", "running", "pending"])
		return parents
			.filter((parent) => parent.callOutcomeIds?.length)
			.flatMap((parent) =>
				this.callOutcomes(parent.id).map((call) => ({
					id: call.id,
					callId: call.callId,
					name: call.name,
					args: call.args,
					result: call.result,
					status: call.status,
					owner: {
						...parent.owner,
						runId: call.runId,
						sessionId: call.sessionId,
						parentJobId: parent.id,
						parentIteration: call.iteration,
						messageId: undefined,
					},
					mode: "wait" as const,
					resources: [],
					dependencies: [],
					external: [],
					createdAt: call.at,
					updatedAt: call.at,
					deliveredAt: call.at,
				})),
			)
	}
	private completedCall(id: string): ToolJob | null {
		const parent = this.files.list(["queued", "running", "pending"]).find((row) => row.callOutcomeIds?.includes(id))
		return parent ? (this.completedCalls(parent.id).find((call) => call.id === id) ?? null) : null
	}
	onCompletion(id: string, listener: (job: ToolJob) => void): () => void {
		return this.files.onCompletion(id, () => {
			const job = this.get(id)
			if (job) listener(job)
		})
	}
	getMetadata(id: string): ToolJobMetadata | null {
		const row = this.files.get(id)
		if (row) return metadata(row)
		const call = this.completedCall(id)
		if (!call) return null
		const { args: _args, result: _result, ...meta } = call
		return meta
	}
	getSummary(id: string): JobSummary | null {
		return (
			this.files.get(id)?.summary ??
			(this.completedCall(id) ? jobSummary(this.completedCall(id)!.args, this.completedCall(id)!.result) : null)
		)
	}
	getArguments(id: string): Record<string, unknown> | null {
		const row = this.files.read(id, "args.json")
		if (!row) return this.completedCall(id)?.args ?? null
		if (!object(row.value)) throw new JobStorageError("Tool job arguments unavailable")
		return row.value
	}
	getResult(id: string): ToolResult | null {
		const meta = this.files.get(id)
		if (!meta) return this.completedCall(id)?.result ?? null
		if (meta.resultRevision === null) return null
		const row = this.files.read(id, "result.json")
		if (
			row?.revision !== meta.resultRevision ||
			!object(row.value) ||
			typeof row.value.ok !== "boolean" ||
			typeof row.value.text !== "string"
		)
			throw new JobStorageError("Tool job result unavailable; recovery will retry")
		return row.value as unknown as ToolResult
	}
	get(id: string): ToolJob | null {
		const meta = this.getMetadata(id)
		if (!meta) return null
		const args = this.getArguments(id)
		if (!args) throw new JobStorageError("Tool job arguments unavailable; recovery will retry")
		return { ...meta, args, result: this.getResult(id) }
	}
	listMetadata(statuses?: JobStatus[]): ToolJobMetadata[] {
		return this.files.list(statuses).map(metadata)
	}
	sessionJobs(sessionId: string): ToolJobMetadata[] {
		this.files.requireInventory(sessionId)
		return [
			...this.files.list(undefined, sessionId).map(metadata),
			...this.completedCalls()
				.filter((call) => call.owner.sessionId === sessionId)
				.map(({ args: _args, result: _result, ...meta }) => meta),
		]
	}
	latestCall(callId: string, sessionId: string): ToolJobMetadata | undefined {
		return this.sessionJobs(sessionId).findLast((row) => row.callId === callId)
	}
	recoveryJobs(runId: string, sessionId: string): Pick<ToolJob, "id" | "mode" | "status" | "owner">[] {
		return this.sessionJobs(sessionId)
			.filter((row) => row.owner.runId === runId)
			.map(({ id, mode, status, owner }) => ({ id, mode, status, owner }))
	}
	recoveryStatus(id: string): Pick<ToolJob, "mode" | "status"> | undefined {
		const row = this.getMetadata(id)
		return row ? { mode: row.mode, status: row.status } : undefined
	}
	list(statuses?: JobStatus[]): ToolJob[] {
		return this.listMetadata(statuses).map((row) => this.get(row.id)!)
	}
	children(parentId: string, sessionId?: string, iteration?: number): ToolJob[] {
		this.files.requireInventory(sessionId)
		const rows = this.files.list(undefined, sessionId).map(metadata)
		return [
			...rows.filter((row) => row.owner.parentJobId === parentId).map((row) => this.get(row.id)!),
			...this.completedCalls(parentId),
		].filter(
			(row) =>
				row.owner.parentJobId === parentId &&
				(sessionId === undefined || row.owner.sessionId === sessionId) &&
				(iteration === undefined || row.owner.parentIteration === iteration),
		)
	}
	create(
		input: Omit<ToolJob, "id" | "status" | "result" | "external" | "createdAt" | "updatedAt" | "deliveredAt">,
	): ToolJob {
		for (const dependency of input.dependencies) this.assertNotAncestor(input.owner.parentJobId, dependency)
		const key = `${input.owner.runId}:${input.callId}`
		const old =
			this.files.byCall(key) ??
			(input.owner.parentJobId ? this.completedCalls(input.owner.parentJobId) : []).find(
				(call) => `${call.owner.runId}:${call.callId}` === key,
			)
		if (old) {
			if (old.name !== input.name || JSON.stringify(this.getArguments(old.id)) !== JSON.stringify(input.args))
				throw new Error("Tool-call ID reused for different arguments")
			return this.get(old.id)!
		}
		for (const id of input.dependencies)
			if (!this.recoveryStatus(id)) throw new Error(`Unknown prerequisite job ${id}`)
		const now = Date.now(),
			id = randomUUID()
		const { args } = input
		const record: JobRecord = {
			name: input.name,
			callId: input.callId,
			mode: input.mode,
			owner: input.owner,
			resources: input.resources,
			dependencies: input.dependencies,
			cancelRequested: input.cancelRequested ?? false,
			id,
			revision: 0,
			order: this.files.reserve("order"),
			callKey: key,
			status: "queued",
			external: [],
			resultRevision: null,
			createdAt: now,
			updatedAt: now,
			deliveredAt: null,
			summary: jobSummary(args, null),
			event: null,
		}
		this.files.commit(record, { "args.json": args })
		return this.get(id)!
	}
	assertNotAncestor(parentId: string | undefined, target: unknown): void {
		let ancestor = parentId ? this.getMetadata(parentId) : null
		const seen = new Set<string>()
		while (ancestor && !seen.has(ancestor.id)) {
			if (ancestor.id === target) throw new Error("A child job cannot wait for or cancel its own ancestor job")
			seen.add(ancestor.id)
			ancestor = ancestor.owner.parentJobId ? this.getMetadata(ancestor.owner.parentJobId) : null
		}
	}
	private change(
		id: string,
		update: (record: JobRecord) => boolean | void,
		writes: Record<string, unknown> = {},
	): boolean {
		const record = this.files.get(id)
		if (!record || update(record) === false) return false
		record.revision++
		this.files.commit(record, writes)
		return true
	}
	claim(id: string): boolean {
		return this.change(id, (row) => {
			if (row.status !== "queued") return false
			row.status = "running"
			row.updatedAt = Date.now()
		})
	}
	requestCancellation(id: string): void {
		this.change(id, (row) => {
			row.cancelRequested = true
			row.updatedAt = Date.now()
		})
	}
	requeue(id: string): void {
		this.change(id, (row) => {
			if (row.status !== "running") return false
			row.status = "queued"
			row.updatedAt = Date.now()
		})
	}
	private resultChange(id: string, result: ToolResult, update: (record: JobRecord) => boolean | void): boolean {
		return this.change(
			id,
			(row) => {
				if (update(row) === false) return false
				row.resultRevision = row.revision + 1
				row.summary = {
					...row.summary,
					...jobSummary({}, result),
					argumentsPreview: row.summary.argumentsPreview,
					filename: row.summary.filename,
					path: row.summary.path,
				}
				row.updatedAt = Date.now()
			},
			{ "result.json": result },
		)
	}
	progress(id: string, result: ToolResult): void {
		this.resultChange(id, result, (row) => ["running", "pending"].includes(row.status))
	}
	pending(id: string, external: ToolJob["external"], result: ToolResult): void {
		this.resultChange(id, result, (row) => {
			if (row.status !== "running") return false
			row.status = "pending"
			row.external = external
		})
	}
	finish(
		id: string,
		status: Extract<JobStatus, "succeeded" | "failed" | "cancelled" | "unknown">,
		result: ToolResult,
	): ToolJob {
		if (!this.getMetadata(id)) throw new Error("Tool job not found")
		this.resultChange(id, result, (row) => {
			if (terminalJobStatuses.includes(row.status)) return false
			row.status = status
			if (
				row.mode === "async" &&
				row.owner.sessionId &&
				(status === "failed" || status === "unknown") &&
				!row.event
			)
				row.event = this.newEvent(row, "failure")
		})
		const completed = this.get(id)!
		this.files.notifyCompletion(id)
		return completed
	}
	undelivered(): ToolJobMetadata[] {
		return this.files.list(undefined, undefined, true).map(metadata)
	}
	markDelivered(id: string): void {
		this.change(id, (row) => {
			row.deliveredAt = Date.now()
		})
		this.removeFinished(id)
	}
	/** Finished results are handed off, never retained as job history. */
	removeFinished(id: string): void {
		const row = this.files.get(id)
		if (!row || !terminalJobStatuses.includes(row.status) || row.deliveredAt === null) return
		if (row.event && row.event.status !== "done") this.transferContinuation(row)
		const unfinished = this.files.list(["queued", "running", "pending"])
		if (unfinished.some((child) => child.owner.parentJobId === id)) return
		const parent = row.owner.parentJobId ? this.files.get(row.owner.parentJobId) : null
		if (parent && !terminalJobStatuses.includes(parent.status)) {
			const job = this.get(id)!
			const calls = this.callOutcomes(parent.id).filter((call) => call.callId !== job.callId)
			calls.push({
				id: job.id,
				callId: job.callId,
				name: job.name,
				runId: job.owner.runId,
				sessionId: job.owner.sessionId,
				iteration: job.owner.parentIteration,
				args: job.args,
				result: job.result,
				status: job.status,
				at: job.updatedAt,
			})
			this.saveCheckpoint(parent.id, { "call-results.json": calls })
		}
		for (const dependent of unfinished) {
			if (!dependent.dependencies.includes(id)) continue
			if (row.status === "succeeded")
				this.change(dependent.id, (next) => {
					next.dependencies = next.dependencies.filter((key) => key !== id)
				})
			else
				this.finish(dependent.id, "failed", {
					ok: false,
					text: "A prerequisite tool job did not succeed; this action was not executed.",
				})
		}
		this.files.removeCompleted(id)
		if (parent && terminalJobStatuses.includes(parent.status)) this.removeFinished(parent.id)
	}
	private transferContinuation(source: JobRecord): void {
		const event = source.event!
		const id = `notice-${event.id}`
		if (this.files.get(id)) return
		const args = {
			origin_job_id: source.id,
			tool: source.name,
			status: source.status,
			message: source.summary.outcomePreview,
		}
		this.files.commit(
			{
				id,
				callId: `notice-${event.id}`,
				callKey: `notice:${source.id}`,
				name: COMPLETION_NOTICE,
				mode: "async",
				owner: {
					userId: source.owner.userId,
					sessionId: source.owner.sessionId,
					runId: source.owner.runId,
					workspace: source.owner.workspace,
					messageId: source.owner.messageId,
					continuation: source.owner.continuation,
					profile: source.owner.profile,
				},
				resources: [],
				dependencies: [],
				status: "pending",
				external: [],
				revision: 0,
				order: this.files.reserve("order"),
				createdAt: event.createdAt,
				updatedAt: Date.now(),
				deliveredAt: null,
				resultRevision: null,
				summary: jobSummary(args, null),
				event: { ...event, jobId: id },
			},
			{ "args.json": args },
		)
	}
	private completeContinuation(id: string): void {
		if (this.files.get(id)?.name !== COMPLETION_NOTICE) return
		this.change(id, (row) => {
			row.status = "succeeded"
			row.deliveredAt = Date.now()
		})
		this.files.removeCompleted(id)
	}
	pruneFinished(): void {
		for (const row of this.files.list()) {
			if (row.name === COMPLETION_NOTICE && row.event?.status === "done") this.completeContinuation(row.id)
			else if (terminalJobStatuses.includes(row.status) && row.deliveredAt !== null) this.removeFinished(row.id)
		}
	}
	private newEvent(row: JobRecord, kind: FailureEvent["kind"]): FailureRecord {
		return {
			id: this.files.reserve("event"),
			jobId: row.id,
			sessionId: row.owner.sessionId!,
			runId: null,
			kind,
			status: "queued",
			createdAt: Date.now(),
			attempts: 0,
			nextAttemptAt: 0,
		}
	}
	failures(sessionId?: string): FailureEvent[] {
		return this.files
			.eventJobs()
			.flatMap((row) =>
				row.event?.status === "queued" &&
				row.event.nextAttemptAt <= Date.now() &&
				(!sessionId || row.event.sessionId === sessionId)
					? [this.eventView(row.event)]
					: [],
			)
	}
	private eventView(event: FailureRecord): FailureEvent {
		const { id, jobId, sessionId, runId, kind } = event
		return { id, jobId, sessionId, runId, kind }
	}
	hasUnfinishedEvents(sessionId: string): boolean {
		return this.files.eventJobs().some((row) => row.event?.sessionId === sessionId && row.event.status !== "done")
	}
	claimFailures(sessionId: string, runId: string, ids?: number[]): FailureEvent[] {
		const events = this.failures(sessionId).filter((event) => !ids || ids.includes(event.id))
		const claimed: FailureEvent[] = []
		for (const event of events) {
			if (
				this.change(event.jobId, (row) => {
					if (row.event?.status !== "queued" || row.event.id !== event.id) return false
					row.event.status = "running"
					row.event.runId = runId
				})
			)
				claimed.push(event)
		}
		return claimed
	}
	ackFailures(ids: number[], runId: string): void {
		for (const row of this.files.eventJobs()) {
			if (!row.event || !ids.includes(row.event.id) || row.event.runId !== runId) continue
			this.change(row.id, (next) => {
				next.event!.status = "done"
			})
			this.completeContinuation(row.id)
		}
		this.pruneFinished()
	}
	dismissFailure(id: number): void {
		const row = this.files.eventJobs().find((job) => job.event?.id === id && job.event.status === "queued")
		if (!row) return
		this.change(row.id, (next) => {
			next.event!.status = "done"
		})
		this.completeContinuation(row.id)
		this.pruneFinished()
	}
	recoverFailures(): void {
		for (const row of this.files.eventJobs())
			if (row.event?.status === "running")
				this.change(row.id, (next) => {
					next.event!.status = "queued"
					next.event!.runId = null
				})
	}
	enqueueResume(id: string): void {
		this.change(id, (row) => {
			if (!row.owner.sessionId || row.event) return false
			row.event = this.newEvent(row, "resume")
		})
	}
	releaseFailures(runId: string): void {
		for (const row of this.files.eventJobs())
			if (row.event?.status === "running" && row.event.runId === runId)
				this.change(row.id, (next) => {
					const event = next.event!
					event.nextAttemptAt = Date.now() + Math.min(60_000, 1000 * (1 << Math.min(event.attempts, 6)))
					event.attempts++
					event.status = "queued"
					event.runId = null
				})
	}
	readCheckpoint<T>(id: string, path: string): T | null {
		return (this.files.read(id, path)?.value as T | undefined) ?? null
	}
	saveCheckpoint(id: string, writes: Record<string, unknown>, summary?: JobSummary["comic"]): void {
		this.change(
			id,
			(row) => {
				if (Array.isArray(writes["call-results.json"]))
					row.callOutcomeIds = (writes["call-results.json"] as CallOutcome[]).map((call) => call.id)
				if (summary) row.summary.comic = summary
				if ("comic.json" in writes)
					row.comicTimestamps = {
						createdAt: row.comicTimestamps?.createdAt ?? Date.now(),
						updatedAt: Date.now(),
					}
			},
			writes,
		)
	}
}

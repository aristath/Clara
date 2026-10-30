import { JobStorageError } from "../jobs/records"
import type { ToolJob, ToolJobStore, JobStatus } from "../jobs/store"
import { terminalJobStatuses } from "../jobs/store"
import type { ToolResult } from "../types"
import { executionResources, splitExecutionArguments } from "../execution-policy"
import { conditionMet, parseWorkflow, substitute, type WorkflowBody } from "./spec"
import { WorkflowStore, type Iteration } from "./store"
import { errorMessage } from "@clara/shared"
import { workflowOutputs } from "./results"
import { magiVerdict, MAGI_REVIEWERS } from "../../instructions/magi"

export interface WorkflowBackend {
	acknowledgeAgent?(iteration: Iteration): void
	startAgent(
		job: ToolJob,
		index: number,
		body: Extract<WorkflowBody, { prompt: string }>,
		context: Record<string, unknown>,
		signal: AbortSignal,
	): Promise<{ sessionId: string; queueId: number }>
	agentResult(job: ToolJob, iteration: Iteration): Promise<{ status: JobStatus; result: ToolResult } | null>
}
export class WorkflowCoordinator {
	readonly iterations: WorkflowStore
	constructor(
		readonly jobs: ToolJobStore,
		private backend: WorkflowBackend,
	) {
		this.iterations = new WorkflowStore(jobs)
	}
	start(job: ToolJob): ToolResult {
		parseWorkflow(job.name, job.args)
		return { ok: true, text: "Workflow accepted.", data: { workflow_id: job.id, progress: { completed: 0 } } }
	}
	async poll(job: ToolJob, signal: AbortSignal): Promise<ToolResult | null> {
		const spec = parseWorkflow(job.name, job.args)
		// Queue acknowledgments are replay-safe even if a crash follows checkpoint publication.
		for (const row of this.iterations.list(job.id))
			if (terminalJobStatuses.includes(row.status)) this.backend.acknowledgeAgent?.(row)
		for (const row of this.iterations.list(job.id).filter((item) => item.status === "running")) {
			signal.throwIfAborted()
			if (row.childId) {
				const child = this.jobs.get(row.childId)
				if (!child)
					this.iterations.finish(job.id, row.index, "unknown", {
						ok: false,
						text: "Iteration job is missing.",
						data: { outcomeUnknown: true },
					})
				else if (terminalJobStatuses.includes(child.status))
					this.iterations.finish(
						job.id,
						row.index,
						child.status,
						child.result ?? { ok: false, text: "Iteration has no stored result." },
					)
			} else {
				const outcome = await this.backend.agentResult(job, row)
				if (outcome) {
					this.iterations.finish(job.id, row.index, outcome.status, outcome.result)
					this.backend.acknowledgeAgent?.(row)
				}
			}
		}
		let rows = this.iterations.list(job.id)
		const completed = rows.filter((row) => terminalJobStatuses.includes(row.status) && !row.result?.data?.skipped)
		const failures = completed.filter((row) => row.status !== "succeeded")
		const active = rows.filter((row) => row.status === "running")
		const last = completed.at(-1)
		let met: boolean
		try {
			met = !!last?.result && last.status === "succeeded" && conditionMet(spec, last.result)
		} catch (error) {
			return { ok: false, text: errorMessage(error), data: { job_id: job.id, completed: completed.length } }
		}
		const stopped = (job.cancelRequested ?? false) || (spec.onError === "stop" && failures.length > 0) || met
		if (stopped) {
			for (const row of rows.filter((item) => item.status === "queued"))
				this.iterations.finish(job.id, row.index, "cancelled", {
					ok: false,
					text: "Iteration was not started because the loop stopped.",
					data: { skipped: true },
				})
		}
		if (!active.length && (stopped || completed.length >= spec.limit)) {
			if (spec.kind === "magi")
				return job.cancelRequested
					? { ok: false, text: "MAGI review cancelled.", data: { cancelled: true } }
					: reviewedMagiVerdict(rows.map((row) => row.result))
			if (spec.kind === "agent")
				return completed[0]?.result ?? { ok: false, text: "Agent cancelled.", data: { cancelled: true } }
			const exhausted = !!spec.until && !met && !job.cancelRequested && completed.length >= spec.limit
			return {
				ok: !job.cancelRequested && !failures.length && !exhausted,
				...workflowOutputs(completed.map((row) => row.result)),
				text: job.cancelRequested
					? "Loop cancelled."
					: exhausted
						? "Iteration limit reached without satisfying until."
						: failures.length
							? "Loop completed with unsuccessful iterations."
							: "Loop completed.",
				data: {
					job_id: job.id,
					completed: completed.length,
					total: spec.kind === "foreach" ? spec.limit : undefined,
					failed: failures.length,
					condition_met: met,
					cancelled: job.cancelRequested === true,
					outcomeUnknown: failures.some((row) => row.status === "unknown"),
					results: completed.map((row) => ({ index: row.index, status: row.status, result: row.result })),
				},
			}
		}
		if (spec.kind === "magi" && completed.length === MAGI_REVIEWERS.length && !active.length) {
			const votes = magiVerdict(rows.map((row) => row.result))
			if (!votes.ok) return votes
		}
		if (!stopped && (active.length > 0 || !last || Date.now() >= last.updatedAt + spec.intervalMs)) {
			while (
				rows.filter((row) => !terminalJobStatuses.includes(row.status)).length < spec.concurrency &&
				rows.length < spec.limit
			) {
				signal.throwIfAborted()
				const index = rows.length
				this.iterations.ensure(job.id, index)
				rows = this.iterations.list(job.id)
			}
			for (const row of rows.filter((item) => item.status === "queued")) {
				signal.throwIfAborted()
				const context = {
					item: spec.kind === "foreach" || spec.kind === "magi" ? spec.items[row.index] : null,
					index: row.index,
					previous:
						spec.concurrency === 1
							? (rows.find((item) => item.index === row.index - 1)?.result ?? null)
							: null,
				}
				try {
					if ("tool" in spec.body) {
						const rendered = substitute(spec.body.args, context) as Record<string, unknown>
						if (spec.kind === "magi" && row.index === MAGI_REVIEWERS.length)
							rendered.prompt = JSON.stringify({
								reviews: rows.slice(0, MAGI_REVIEWERS.length).map((r, i) => ({
									agent: MAGI_REVIEWERS[i],
									response: r.result!.text,
								})),
							})
						const { args, options } = splitExecutionArguments(rendered)
						if (["tool_job_wait", "tool_job_cancel"].includes(spec.body.tool))
							this.jobs.assertNotAncestor(job.id, args.job_id)
						const body = spec.body
						{
							const child = this.jobs.create({
								name: body.tool,
								args,
								callId: "iteration:" + row.index,
								owner: {
									...job.owner,
									runId: job.id,
									messageId: undefined,
									parentJobId: job.id,
									parentIteration: row.index,
								},
								resources: executionResources(body.tool, args, job.owner.userId),
								dependencies: options.depends_on ?? [],
							})
							this.iterations.link(job.id, row.index, { childId: child.id })
						}
					} else {
						const link = await this.backend.startAgent(job, row.index, spec.body, context, signal)
						this.iterations.link(job.id, row.index, link)
					}
				} catch (error) {
					if (signal.aborted || error instanceof JobStorageError) throw error
					this.iterations.finish(job.id, row.index, "failed", { ok: false, text: errorMessage(error) })
					if (spec.onError === "stop") break
				}
			}
		}
		rows = this.iterations.list(job.id)
		this.jobs.progress(job.id, {
			ok: true,
			text: "Workflow is running.",
			data: {
				workflow_id: job.id,
				progress: {
					completed: rows.filter(
						(row) => terminalJobStatuses.includes(row.status) && !row.result?.data?.skipped,
					).length,
					running: rows.filter((row) => row.status === "running").length,
					total: spec.kind === "foreach" ? spec.limit : undefined,
					limit: spec.limit,
				},
			},
		})
		return null
	}
}

function reviewedMagiVerdict(results: (ToolResult | null)[]): ToolResult {
	const expected = magiVerdict(results)
	const verdict = results[MAGI_REVIEWERS.length]
	if (!expected.ok) return expected
	if (!verdict?.ok) return verdict ?? { ok: false, text: "MAGI aggregator response is missing." }
	const decision = [...verdict.text.matchAll(/CONSENSUS:\s*(approve|reject|error)/gi)].at(-1)?.[1]?.toLowerCase()
	const tally = [...verdict.text.matchAll(/TALLY:\s*(\d)\s*\/\s*3/gi)].at(-1)?.[1]
	const approvals = (expected.data!.votes as { vote: string }[]).filter((v) => v.vote === "approve").length
	if (decision !== expected.data!.decision || Number(tally) !== approvals)
		return {
			ok: false,
			text: "MAGI's verdict did not match the saved reviewer votes; the review remains unapplied.",
			data: { reviews: expected.data },
		}
	return { ...verdict, data: expected.data }
}

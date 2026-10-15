import { randomUUID } from "node:crypto"
import { firstNonEmpty, normalizePlaybookInputs } from "@clara/shared"
import type {
	WorkItem,
	WorkItemInput,
	WorkQueueStatus,
	PlaybookRun,
	PlaybookRunInput,
	PlaybookRunPatch,
	PlaybookRunStep,
	PlaybookRunStepInput,
	PlaybookRunEvent,
} from "../../core/app-store/types.ts"
import { PlaybookStorageError, queuePath, runPath, stepPath, eventPath } from "./records.ts"
import type { PlaybookFiles } from "./files.ts"

type WorkMeta = Omit<WorkItem, "inputs"> & { order: number }
type RunMeta = Omit<PlaybookRun, "inputs" | "outputArtifacts"> & { order: number }
type StepMeta = Omit<PlaybookRunStep, "inputArtifacts" | "outputArtifacts">
const activeWork = (status: string) => ["queued", "claimed", "running"].includes(status)
const terminalRun = (status: string) => ["succeeded", "failed", "cancelled", "interrupted"].includes(status)
const byWorkOrder = (a: WorkMeta, b: WorkMeta) => a.createdAt - b.createdAt || a.order - b.order
export function buildPlaybookFileStore(files: PlaybookFiles) {
	const withPlaybookTransaction = <T>(fn: () => T): T => files.atomic(fn)
	const allWork = (active = false) => (files.metadata("queue", active) as unknown as WorkMeta[]).sort(byWorkOrder)
	const allRuns = (active = false) => files.metadata("runs", active) as unknown as RunMeta[]
	function work(meta: WorkMeta): WorkItem {
		const { order: _, ...item } = meta
		return { ...item, inputs: files.read<WorkItem["inputs"]>(`${queuePath(meta.id)}/inputs.json`)! }
	}
	function run(meta: RunMeta): PlaybookRun {
		const { order: _, ...record } = meta
		return {
			...record,
			inputs: files.read<PlaybookRun["inputs"]>(`${runPath(meta.id)}/inputs.json`)!,
			outputArtifacts: files.read<unknown[]>(`${runPath(meta.id)}/artifacts.json`)!,
		}
	}
	function saveWork(meta: WorkMeta): WorkItem {
		files.write(`${queuePath(meta.id)}/meta.json`, meta)
		return work(meta)
	}
	function getWorkItem(id: string): WorkItem | null {
		const meta = files.read<WorkMeta>(`${queuePath(id)}/meta.json`, true)
		return meta ? work(meta) : null
	}
	function enqueueWorkItem(input: WorkItemInput, now = Date.now()): WorkItem {
		return files.atomic(() => {
			files.assertAdmissionSafe()
			const dedupeKey = firstNonEmpty(input.dedupeKey) ?? null
			if (dedupeKey) {
				const existing = allWork(true).find((item) => item.dedupeKey === dedupeKey)
				if (existing) return work(existing)
			}
			const id = input.id ?? randomUUID()
			if (files.read(`${queuePath(id)}/meta.json`, true)) throw new Error(`Work item already exists: ${id}`)
			const meta: WorkMeta = {
				id,
				scheduleId: input.scheduleId,
				playbookId: input.playbookId,
				runAsUserId: input.runAsUserId,
				title: firstNonEmpty(input.title) ?? null,
				dedupeKey,
				priority: input.priority ?? 0,
				reasoningEffort: firstNonEmpty(input.reasoningEffort) ?? null,
				status: "queued",
				eligibleAt: input.eligibleAt ?? now,
				claimedAt: null,
				startedAt: null,
				finishedAt: null,
				error: null,
				createdAt: now,
				updatedAt: now,
				order: files.allocate("nextOrder"),
			}
			files.write(`${queuePath(id)}/inputs.json`, normalizePlaybookInputs(input.inputs) ?? {})
			return saveWork(meta)
		})
	}
	function claimNextWorkItem(now = Date.now()): WorkItem | null {
		return files.atomic(() => {
			if (files.hasAmbiguousOperation()) return null
			const candidates = allWork(true)
				.filter(
					(item) =>
						item.status === "queued" &&
						item.eligibleAt <= now &&
						!files.blocked(queuePath(item.id)) &&
						!files.blocked(runPath(item.id)),
				)
				.sort((a, b) => b.priority - a.priority || byWorkOrder(a, b))
			for (const candidate of candidates) {
				try {
					const result = work({ ...candidate, status: "claimed", claimedAt: now, updatedAt: now })
					files.write(`${queuePath(candidate.id)}/meta.json`, {
						...candidate,
						status: "claimed",
						claimedAt: now,
						updatedAt: now,
					})
					return result
				} catch (error) {
					if (!(error instanceof PlaybookStorageError)) throw error
					files.defer(queuePath(candidate.id), () => {
						work(candidate)
					})
					console.warn(`Playbook work ${candidate.id} deferred until its inputs recover`, error)
				}
			}
			return null
		})
	}
	const findActive = (key: "scheduleId" | "playbookId" | "dedupeKey", value: string) => {
		const meta = allWork(true).find((item) => item[key] === value)
		return meta ? work(meta) : null
	}
	function markWorkItemRunning(id: string, now = Date.now()): WorkItem | null {
		return files.atomic(() => {
			const meta = files.read<WorkMeta>(`${queuePath(id)}/meta.json`, true)
			return meta?.status === "claimed"
				? saveWork({ ...meta, status: "running", startedAt: now, updatedAt: now })
				: null
		})
	}
	function finishWorkItem(
		id: string,
		status: Extract<WorkQueueStatus, "done" | "error" | "cancelled">,
		error: string | null = null,
		now = Date.now(),
	): WorkItem | null {
		return files.atomic(() => {
			const meta = files.read<WorkMeta>(`${queuePath(id)}/meta.json`, true)
			if (!meta || !activeWork(meta.status)) return null
			return saveWork({ ...meta, status, error, finishedAt: now, updatedAt: now })
		})
	}
	function createPlaybookRun(input: PlaybookRunInput, now = Date.now()): PlaybookRun {
		return files.atomic(() => {
			const id = input.id ?? randomUUID()
			if (files.read(`${runPath(id)}/meta.json`, true)) throw new Error(`Playbook run already exists: ${id}`)
			const meta: RunMeta = {
				id,
				order: files.allocate("nextOrder"),
				playbookId: input.playbookId,
				playbookHash: input.playbookHash ?? null,
				reasoningEffort: firstNonEmpty(input.reasoningEffort) ?? null,
				mode: input.mode,
				triggeringUserId: input.triggeringUserId ?? null,
				runAsUserId: input.runAsUserId,
				title: firstNonEmpty(input.title) ?? null,
				status: input.status ?? "queued",
				currentStepId: null,
				error: null,
				workItemId: input.workItemId ?? null,
				createdAt: now,
				startedAt: null,
				completedAt: null,
				updatedAt: now,
			}
			files.write(`${runPath(id)}/inputs.json`, normalizePlaybookInputs(input.inputs) ?? {})
			files.write(`${runPath(id)}/artifacts.json`, [])
			files.write(`${runPath(id)}/meta.json`, meta)
			return run(meta)
		})
	}
	function getPlaybookRun(id: string): PlaybookRun | null {
		const meta = files.read<RunMeta>(`${runPath(id)}/meta.json`, true)
		return meta ? run(meta) : null
	}
	function updatePlaybookRun(id: string, patch: PlaybookRunPatch, now = Date.now()): PlaybookRun | null {
		return files.atomic(() => {
			const meta = files.read<RunMeta>(`${runPath(id)}/meta.json`, true)
			if (!meta) return null
			const { outputArtifacts, ...changes } = patch
			const next = {
				...meta,
				...Object.fromEntries(Object.entries(changes).filter(([, v]) => v !== undefined)),
				updatedAt: now,
			}
			for (const field of ["reasoningEffort", "title"] as const)
				if (Object.hasOwn(patch, field)) next[field] = firstNonEmpty(patch[field]) ?? null
			if (outputArtifacts !== undefined) files.write(`${runPath(id)}/artifacts.json`, outputArtifacts)
			files.write(`${runPath(id)}/meta.json`, next)
			if (terminalRun(next.status) && next.workItemId)
				finishWorkItem(
					next.workItemId,
					next.status === "succeeded" ? "done" : next.status === "cancelled" ? "cancelled" : "error",
					next.error,
					now,
				)
			return run(next)
		})
	}
	function getPlaybookRunStep(runId: string, stepId: string): PlaybookRunStep | null {
		const meta = files.read<StepMeta>(`${stepPath(runId, stepId)}/meta.json`, true)
		return meta
			? {
					...meta,
					...files.read<Pick<PlaybookRunStep, "inputArtifacts" | "outputArtifacts">>(
						`${stepPath(runId, stepId)}/artifacts.json`,
					)!,
				}
			: null
	}
	function upsertPlaybookRunStep(input: PlaybookRunStepInput, now = Date.now()): PlaybookRunStep {
		return files.atomic(() => {
			if (!files.read(`${runPath(input.runId)}/meta.json`, true))
				throw new Error(`Missing playbook run ${input.runId}`)
			const current = getPlaybookRunStep(input.runId, input.stepId)
			const next: PlaybookRunStep = {
				runId: input.runId,
				stepId: input.stepId,
				stepType: input.stepType,
				status: input.status ?? "pending",
				inputArtifacts: input.inputArtifacts ?? current?.inputArtifacts ?? [],
				outputArtifacts: input.outputArtifacts ?? current?.outputArtifacts ?? [],
				timeoutSeconds: current?.timeoutSeconds ?? null,
				retryCount: input.retryCount ?? current?.retryCount ?? 0,
				requiresLlm: current?.requiresLlm ?? false,
				waitedForIdle: current?.waitedForIdle ?? false,
				resumePolicy: input.resumePolicy ?? current?.resumePolicy ?? "auto",
				idempotencyKey: current?.idempotencyKey ?? null,
				error: current?.error ?? null,
				startedAt: current?.startedAt ?? null,
				completedAt: current?.completedAt ?? null,
				updatedAt: now,
			}
			for (const field of [
				"timeoutSeconds",
				"requiresLlm",
				"waitedForIdle",
				"idempotencyKey",
				"error",
				"startedAt",
				"completedAt",
			] as const)
				if (Object.hasOwn(input, field))
					Object.assign(next, {
						[field]: input[field] ?? (field === "requiresLlm" || field === "waitedForIdle" ? false : null),
					})
			const { inputArtifacts, outputArtifacts, ...meta } = next
			files.write(`${stepPath(input.runId, input.stepId)}/artifacts.json`, { inputArtifacts, outputArtifacts })
			files.write(`${stepPath(input.runId, input.stepId)}/meta.json`, meta)
			return next
		})
	}
	function listPlaybookRunSteps(runId: string): PlaybookRunStep[] {
		// Directory names encode identities; each checkpoint retains the exact logical ID.
		return files
			.directories(`${runPath(runId)}/steps`)
			.map((name) => {
				const meta = files.read<StepMeta>(`${runPath(runId)}/steps/${name}/meta.json`)!
				return getPlaybookRunStep(runId, meta.stepId)!
			})
			.sort((a, b) => a.updatedAt - b.updatedAt || Buffer.compare(Buffer.from(a.stepId), Buffer.from(b.stepId)))
	}
	function appendPlaybookRunEvent(
		runId: string,
		eventType: string,
		payload: unknown,
		stepId: string | null = null,
		now = Date.now(),
	): void {
		files.atomic(() => {
			if (!files.read(`${runPath(runId)}/meta.json`, true)) throw new Error(`Missing playbook run ${runId}`)
			const event: PlaybookRunEvent = {
				id: files.allocate("nextEventId"),
				runId,
				stepId,
				eventType,
				payload,
				createdAt: now,
			}
			files.write(eventPath(runId, now, event.id), event)
			const output = (payload as { output?: unknown } | null)?.output
			if (eventType === "node:complete" && typeof output === "string") {
				if (stepId) files.write(`${stepPath(runId, stepId)}/output.json`, { eventId: event.id, output })
				files.write(`${runPath(runId)}/last-output.json`, { path: eventPath(runId, now, event.id) })
			}
		})
	}
	function getPlaybookRunOutput(
		runId: string,
	): { stepId: string | null; label: string | null; output: string } | null {
		const pointer = files.read<{ path: string }>(`${runPath(runId)}/last-output.json`, true)
		if (!pointer) return null
		if (!pointer.path.startsWith(`${runPath(runId)}/events/`)) throw new Error("Invalid playbook output pointer")
		const event = files.read<PlaybookRunEvent>(pointer.path)!,
			payload = event.payload as { output: string; label?: string }
		if (typeof payload.output !== "string") throw new Error("Playbook final output is unavailable")
		return {
			stepId: event.stepId,
			label: typeof payload.label === "string" ? payload.label : event.stepId,
			output: payload.output,
		}
	}
	function getPlaybookStepOutput(runId: string, stepId: string): string | null {
		return files.read<{ output: string }>(`${stepPath(runId, stepId)}/output.json`, true)?.output ?? null
	}
	function listPlaybookRunEvents(runId: string, limit = 500, afterId?: number): PlaybookRunEvent[] {
		let names = files.entries(`${runPath(runId)}/events`)
		if (afterId !== undefined) {
			const index = names.findIndex((name) => Number(name.slice(21, -5)) === afterId)
			names = index >= 0 ? names.slice(index + 1) : names.filter((name) => Number(name.slice(21, -5)) > afterId)
		}
		return names
			.slice(0, Math.max(1, Math.floor(limit)))
			.map((name) => files.read<PlaybookRunEvent>(`${runPath(runId)}/events/${name}`)!)
	}
	function recoverInterruptedWorkItems(now = Date.now()) {
		return files.atomic(() => {
			const recovered: { id: string; scheduleId: string }[] = []
			const linkedRuns = new Map(
				allRuns()
					.filter((run) => run.workItemId)
					.map((run) => [run.workItemId, run]),
			)
			for (const meta of allWork(true)) {
				const existing = linkedRuns.get(meta.id)
				if (existing && terminalRun(existing.status)) {
					files.write(`${queuePath(meta.id)}/meta.json`, {
						...meta,
						status:
							existing.status === "succeeded"
								? "done"
								: existing.status === "cancelled"
									? "cancelled"
									: "error",
						error: existing.error,
						finishedAt: now,
						updatedAt: now,
					})
					continue
				}
				if (meta.status !== "claimed" && meta.status !== "running") continue
				files.write(`${queuePath(meta.id)}/meta.json`, {
					...meta,
					status: "queued",
					claimedAt: null,
					startedAt: null,
					error: meta.error ?? "Process restarted before this playbook work finished; queued to resume",
					updatedAt: now,
				})
				recovered.push({ id: meta.id, scheduleId: meta.scheduleId })
			}
			return recovered
		})
	}
	function recoverInterruptedPlaybookRuns(now = Date.now()): PlaybookRun[] {
		const recovered: PlaybookRun[] = []
		const recover = (meta: RunMeta) =>
			files.atomic(() => {
				const queued = meta.workItemId
					? files.read<WorkMeta>(`${queuePath(meta.workItemId)}/meta.json`, true)?.status === "queued"
					: false
				if (meta.status === "queued" && queued) return
				// Validate all bodies/checkpoints before publishing any recovery changes for this run.
				run(meta)
				const steps = listPlaybookRunSteps(meta.id)
				const next = updatePlaybookRun(
					meta.id,
					{
						status: queued ? "queued" : "interrupted",
						currentStepId: null,
						...(queued ? {} : { completedAt: now }),
						error:
							meta.error ??
							(queued
								? "Process restarted before this playbook run finished; queued to resume"
								: "Process restarted before this playbook run finished"),
					},
					now,
				)!
				for (const step of steps)
					if (["pending", "running", "waiting"].includes(step.status))
						upsertPlaybookRunStep(
							{
								...step,
								status: "interrupted",
								completedAt: step.completedAt ?? now,
								error: step.error ?? "Process restarted before this playbook step finished",
							},
							now,
						)
				recovered.push(next)
			})
		for (const meta of allRuns(true).sort((a, b) => a.createdAt - b.createdAt || a.order - b.order)) {
			try {
				recover(meta)
			} catch (error) {
				if (!(error instanceof PlaybookStorageError)) throw error
				files.defer(runPath(meta.id), () => recover(meta))
				console.warn(`Playbook run ${meta.id} recovery deferred`, error)
			}
		}
		return recovered
	}

	return {
		withPlaybookTransaction,
		hasRunningWorkItems: () => allWork(true).some((item) => ["claimed", "running"].includes(item.status)),
		enqueueWorkItem,
		claimNextWorkItem,
		getWorkItem,
		getActiveWorkItemForSchedule: (id: string) => findActive("scheduleId", id),
		getActiveWorkItemForPlaybook: (id: string) => findActive("playbookId", id),
		getActiveWorkItemByDedupeKey: (id: string) => findActive("dedupeKey", id),
		listRunningWorkItems: () =>
			allWork(true)
				.filter((item) => ["claimed", "running"].includes(item.status))
				.map(work),
		markWorkItemRunning,
		finishWorkItem,
		recoverInterruptedWorkItems,
		listWorkItems: () => allWork().map(work),
		createPlaybookRun,
		getPlaybookRun,
		updatePlaybookRun,
		listPlaybookRuns: (limit = 50) =>
			allRuns()
				.sort((a, b) => b.updatedAt - a.updatedAt || a.order - b.order)
				.slice(0, Math.max(1, Math.floor(limit)))
				.map(run),
		listActivePlaybookRuns: () =>
			allRuns(true)
				.sort((a, b) => a.createdAt - b.createdAt || a.order - b.order)
				.map(run),
		recoverInterruptedPlaybookRuns,
		upsertPlaybookRunStep,
		getPlaybookRunStep,
		listPlaybookRunSteps,
		appendPlaybookRunEvent,
		listPlaybookRunEvents,
		getPlaybookStepOutput,
		getPlaybookRunOutput,
		close: () => files.close(),
	}
}

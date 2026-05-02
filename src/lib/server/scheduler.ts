import cron from "node-cron"
import type { ScheduledTask } from "node-cron"
import { listWorkflows, getWorkflow } from "./workflows"
import { loadSettings } from "./settings"
import { executeWorkflow } from "./executor"
import { startRunLog } from "./run-log"
import { fireHook } from "./post-run-hook"
import { emitWorkflowActivity, emitWorkflowExecutionActivity } from "./workflow-activity"

interface TaskEntry {
	task: ScheduledTask
	schedule: string
}

const tasks = new Map<string, TaskEntry>()
const running = new Set<string>()
let started = false
let syncing: Promise<void> | null = null

async function runScheduledWorkflow(workflowId: string) {
	if (running.has(workflowId)) {
		console.warn(`Scheduled workflow ${workflowId} skipped because a run is already in progress`)
		return
	}

	running.add(workflowId)
	try {
		const [workflow, settings] = await Promise.all([getWorkflow(workflowId), loadSettings()])
		if (!workflow || !workflow.enabled || !workflow.schedule) return
		if (!settings.defaultModel) {
			console.warn(`Scheduled workflow ${workflow.name} skipped because no default model is configured`)
			return
		}

		const logger = startRunLog(workflowId, workflow.name)
		let status: "done" | "error" = "done"
		try {
			emitWorkflowActivity(logger.runId, workflow, "workflow.started", { scheduled: true })
			for await (const event of executeWorkflow(workflow, settings, undefined, logger)) {
				emitWorkflowExecutionActivity(logger.runId, workflow, event, { scheduled: true })
				if (event.type === "node:error") {
					console.error(`Scheduled workflow ${workflow.name} failed at "${event.label}": ${event.error}`)
					status = "error"
				}
			}
			emitWorkflowActivity(logger.runId, workflow, "workflow.finished", { scheduled: true, status })
			console.info(`Scheduled workflow completed: ${workflow.name}`)
		} catch (err: unknown) {
			status = "error"
			const msg = err instanceof Error ? err.message : String(err)
			emitWorkflowActivity(logger.runId, workflow, "workflow.failed", { scheduled: true, error: msg })
			console.error(`Scheduled workflow ${workflowId} crashed:`, msg)
		} finally {
			logger.finish(status)
			const hookId = settings.postRunHook?.workflowId
			if (hookId && hookId !== workflowId) {
				setImmediate(() => fireHook(hookId, logger.runId, settings))
			}
		}
	} finally {
		running.delete(workflowId)
	}
}

async function syncTasks() {
	const workflows = await listWorkflows()
	const activeIds = new Set<string>()

	for (const workflow of workflows) {
		if (!workflow.enabled || !workflow.schedule) continue
		activeIds.add(workflow.id)

		const existing = tasks.get(workflow.id)
		if (existing) {
			if (existing.schedule === workflow.schedule) continue
			existing.task.stop()
			existing.task.destroy()
		}

		const task = cron.schedule(workflow.schedule, () => {
			void runScheduledWorkflow(workflow.id)
		})
		tasks.set(workflow.id, { task, schedule: workflow.schedule })
	}

	for (const [workflowId, entry] of tasks.entries()) {
		if (activeIds.has(workflowId)) continue
		entry.task.stop()
		entry.task.destroy()
		tasks.delete(workflowId)
	}
}

export async function syncWorkflowScheduler() {
	if (!syncing) {
		syncing = syncTasks().finally(() => {
			syncing = null
		})
	}
	return syncing
}

export async function ensureWorkflowSchedulerStarted() {
	if (started) return
	started = true
	await syncWorkflowScheduler()
}

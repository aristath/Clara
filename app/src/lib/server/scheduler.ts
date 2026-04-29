import cron from "node-cron"
import type { ScheduledTask } from "node-cron"
import { listWorkflows, getWorkflow } from "./workflows"
import { loadSettings } from "./settings"
import { executeWorkflow } from "./executor"

const tasks = new Map<string, ScheduledTask>()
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

		for await (const event of executeWorkflow(workflow, settings)) {
			if (event.type === "node:error") {
				console.error(`Scheduled workflow ${workflow.name} failed at "${event.label}": ${event.error}`)
			}
		}
		console.info(`Scheduled workflow completed: ${workflow.name}`)
	} catch (err: any) {
		console.error(`Scheduled workflow ${workflowId} crashed:`, err.message)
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
			existing.stop()
			existing.destroy()
		}

		const task = cron.schedule(workflow.schedule, () => {
			void runScheduledWorkflow(workflow.id)
		})
		tasks.set(workflow.id, task)
	}

	for (const [workflowId, task] of tasks.entries()) {
		if (activeIds.has(workflowId)) continue
		task.stop()
		task.destroy()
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

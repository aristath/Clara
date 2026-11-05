import { playbookQuery } from "./runtime-files/engine"
import { GoTransportError } from "../core/go-engine"
import { playbookFailure, type Failure } from "./definition-engine"
import { persistPlaybookChange } from "./runtime-files/files"
import { PlaybookStorageError } from "./runtime-files/records"
import { interpretationCallAsync } from "./interpretation-engine"

export async function ensurePlaybookWorkspace(cwd: string): Promise<void> {
	await persistPlaybookChange(() => interpretationCallAsync("ensure-workspace", [cwd]))
}

export function pruneRunCheckpoints(directory: string, runId: string): void {
	try {
		playbookQuery({ domain: "run-state", op: "prune-checkpoints", path: directory, runId, now: Date.now() })
	} catch {
		// Abandoned-checkpoint cleanup is optional; active execution remains available.
	}
}

export class DurableRunState {
	private state: Record<string, string>
	private pending: Promise<void> = Promise.resolve()

	private constructor(
		private readonly file: string,
		initial: Record<string, string>,
	) {
		this.state = { ...initial }
	}

	static async open(file: string, required = false): Promise<DurableRunState> {
		return new DurableRunState(file, await stateRequest<Record<string, string>>("read", file, { required }))
	}

	get(stepId: string): string | undefined {
		return this.state[stepId]
	}

	async set(stepId: string, value: string): Promise<void> {
		this.state[stepId] = value
		await this.write()
	}

	async delete(stepId: string): Promise<void> {
		if (!Object.hasOwn(this.state, stepId)) return
		delete this.state[stepId]
		await this.write()
	}

	flush(): Promise<void> {
		return this.write()
	}

	private write(): Promise<void> {
		const text = `${JSON.stringify(this.state, null, 2)}\n`
		const work = this.pending.catch(() => undefined).then(() => stateRequest<void>("write", this.file, { text }))
		this.pending = work
		return work
	}
}

async function stateRequest<T>(op: string, path: string, fields: Record<string, unknown> = {}): Promise<T> {
	const request = { domain: "run-state", op, path, ...fields }
	const query = async () => {
		const reply = await playbookQuery.async<{ value: T; error?: Failure }>(request)
		if (reply.error) throw playbookFailure(reply.error)
		return reply.value
	}
	if (op !== "read")
		return persistPlaybookChange(async () => {
			try {
				return await query()
			} catch (error) {
				if (error instanceof GoTransportError && !error.recoverable) throw error
				throw new PlaybookStorageError("Playbook checkpoint save is pending", { cause: error })
			}
		})
	try {
		return await query()
	} catch (error) {
		if (!(error instanceof GoTransportError && error.recoverable)) throw error
		return query()
	}
}

import { playbookQuery } from "./runtime-files/engine"
import { GoTransportError } from "../core/go-engine"
import { playbookFailure, type Failure } from "./definition-engine"

export function durableStateKey(stepId: string, loopPath: string): string {
	return loopPath ? `${loopPath}/${stepId}` : stepId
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

	async removeFile(): Promise<void> {
		this.state = {}
		await this.pending.catch(() => undefined)
		await stateRequest("remove", this.file)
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
	try {
		return await query()
	} catch (error) {
		if (!(error instanceof GoTransportError && error.recoverable)) throw error
		return query()
	}
}

import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises"
import { dirname } from "node:path"

export function durableStateKey(stepId: string, loopPath: string): string {
	return loopPath ? `${loopPath}/${stepId}` : stepId
}

export class DurableRunState {
	private state: Record<string, string>

	private constructor(
		private readonly file: string,
		initial: Record<string, string>,
	) {
		this.state = { ...initial }
	}

	static async open(file: string): Promise<DurableRunState> {
		return new DurableRunState(file, await readStateFile(file))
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
		await rm(this.file, { force: true })
	}

	private async write(): Promise<void> {
		const dir = dirname(this.file)
		await mkdir(dir, { recursive: true })
		const tmp = `${this.file}.tmp.${process.pid}.${Date.now()}`
		try {
			await writeFile(tmp, `${JSON.stringify(this.state, null, 2)}\n`, "utf-8")
			await rename(tmp, this.file)
		} catch (error) {
			await rm(tmp, { force: true })
			throw error
		}
	}
}

async function readStateFile(file: string): Promise<Record<string, string>> {
	try {
		const raw = await readFile(file, "utf-8")
		const parsed: unknown = JSON.parse(raw)
		if (!isStringRecord(parsed)) {
			throw new Error(`Playbook state file must be a JSON object of string values: ${file}`)
		}
		return parsed
	} catch (error) {
		if (isNotFound(error)) return {}
		throw error
	}
}

function isStringRecord(value: unknown): value is Record<string, string> {
	if (!value || typeof value !== "object" || Array.isArray(value)) return false
	return Object.values(value).every((entry) => typeof entry === "string")
}

function isNotFound(error: unknown): boolean {
	return typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT"
}

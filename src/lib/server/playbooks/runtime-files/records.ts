import { key } from "../../files/records.ts"
export {
	RecordStorageError as PlaybookStorageError,
	digest,
	key,
	envelope,
	readJson,
	parseRecord,
	writeRecord,
	readRecord,
	type RecordEnvelope,
} from "../../files/records.ts"
export const queuePath = (id: string) => `queue/${key(id).slice(0, 2)}/${key(id)}`
export const runPath = (id: string) => `runs/${key(id).slice(0, 2)}/${key(id)}`
export const stepPath = (runId: string, stepId: string) => `${runPath(runId)}/steps/${key(stepId)}`
export const eventPath = (runId: string, createdAt: number, id: number) =>
	`${runPath(runId)}/events/${String(createdAt).padStart(20, "0")}-${String(id).padStart(20, "0")}.json`

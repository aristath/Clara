import { key } from "../../files/records.ts"
export { RecordStorageError as PlaybookStorageError } from "../../files/records.ts"
export const queuePath = (id: string) => `queue/${key(id).slice(0, 2)}/${key(id)}`
export const runPath = (id: string) => `runs/${key(id).slice(0, 2)}/${key(id)}`
export const stepPath = (runId: string, stepId: string) => `${runPath(runId)}/steps/${key(stepId)}`

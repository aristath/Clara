import type { PlaybookInputs } from "./types.js"
/** Validate JSON inputs without converting structured values into encoded strings. */
export declare function normalizePlaybookInputs(value: unknown, field?: string): PlaybookInputs | undefined
export declare function parsePlaybookInputs(text: string): PlaybookInputs | undefined

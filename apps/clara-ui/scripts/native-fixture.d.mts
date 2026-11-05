import type { Browser } from "playwright-core"
export interface NativeFixture {
	browser: Browser
	port: number
	directory: string
	close(): Promise<void>
}
export function nativeFixture(options?: { coreBaseUrl?: string; serviceAuthPath?: string }): Promise<NativeFixture>

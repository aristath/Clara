import libraryUrl from "../../vendor/guacamole/guacamole-1.6.0.min.js?url"

interface Status {
	code: number
	message?: string
}
export interface Display {
	getElement(): HTMLElement
	getWidth(): number
	getHeight(): number
	scale(value: number): void
	onresize: (() => void) | null
}
interface MouseState {
	x: number
	y: number
	left: boolean
	middle: boolean
	right: boolean
	up: boolean
	down: boolean
}
interface Mouse {
	onEach(types: string[], callback: (event: { state: MouseState }) => void): void
}
interface Keyboard {
	onkeydown: ((key: number) => boolean) | null
	onkeyup: ((key: number) => void) | null
	reset(): void
}
interface Stream {
	sendEnd(): void
}
export interface Client {
	connect(data?: string): void
	disconnect(): void
	getDisplay(): Display
	sendMouseState(state: MouseState, applyDisplayScale?: boolean): void
	sendKeyEvent(pressed: number, key: number): void
	sendSize(width: number, height: number): void
	createClipboardStream(mimetype: string): Stream
	onclipboard: ((stream: Stream, mimetype: string) => void) | null
	onerror: ((status: Status) => void) | null
	onstatechange: ((state: number) => void) | null
}
export interface GuacamoleLibrary {
	WebSocketTunnel: new (url: string) => object
	Client: new (tunnel: object) => Client
	Mouse: (new (element: HTMLElement) => Mouse) & { Touchscreen: new (element: HTMLElement) => Mouse }
	Keyboard: new (element: HTMLElement) => Keyboard
	ArrayBufferWriter: new (stream: Stream) => { sendData(data: ArrayBuffer | Uint8Array): void; sendEnd(): void }
	ArrayBufferReader: new (stream: Stream) => {
		ondata: ((data: ArrayBuffer) => void) | null
		onend: (() => void) | null
	}
}
declare global {
	interface Window {
		Guacamole?: GuacamoleLibrary
	}
}
let loading: Promise<GuacamoleLibrary> | undefined

/** Pinned upstream Apache artifact, loaded locally only when Desktop is opened. */
export function loadGuacamole(): Promise<GuacamoleLibrary> {
	if (window.Guacamole) return Promise.resolve(window.Guacamole)
	return (loading ??= new Promise<GuacamoleLibrary>((resolve, reject) => {
		const script = document.createElement("script")
		script.src = libraryUrl
		script.onload = () => {
			if (window.Guacamole) resolve(window.Guacamole)
			else {
				loading = undefined
				script.remove()
				reject(new Error("Desktop viewer did not load. Try again."))
			}
		}
		script.onerror = () => {
			loading = undefined
			script.remove()
			reject(new Error("Could not load desktop viewer. Try again."))
		}
		document.head.append(script)
	}))
}

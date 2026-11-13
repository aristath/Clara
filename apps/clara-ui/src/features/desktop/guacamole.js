import libraryUrl from "../../vendor/guacamole/guacamole-1.6.0.min.js?url"
let loading
/** Pinned upstream Apache artifact, loaded locally only when Desktop is opened. */
export function loadGuacamole() {
	if (window.Guacamole) return Promise.resolve(window.Guacamole)
	return (loading ??= new Promise((resolve, reject) => {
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

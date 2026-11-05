import { openBrowserTerminal } from "../clara-web/src/shell/terminal-session"
import "@xterm/xterm/css/xterm.css"

interface SessionView {
	profile: string
	dark: boolean
	active: boolean
	focus?: boolean
}
class ClaraTerminal extends HTMLElement {
	private session: ReturnType<typeof openBrowserTerminal> | null = null
	private desired: SessionView | null = null
	private boundProfile: string | null = null
	private attempted = false
	connectedCallback() {
		if (this.desired) this.configure(this.desired)
	}
	disconnectedCallback() {
		this.shutdown()
		this.boundProfile = null
		this.attempted = false
		this.replaceChildren()
	}
	shutdown() {
		this.session?.dispose()
		this.session = null
		this.attempted = true
	}
	configure(input: SessionView) {
		const previous = this.desired
		this.desired = { ...input }
		if (!this.isConnected || !input.profile) return
		if (this.boundProfile && this.boundProfile !== input.profile) {
			this.session?.dispose()
			this.session = null
			this.status("Profile changed. Open a new terminal session.")
			return
		}
		if (!this.attempted) {
			this.attempted = true
			this.boundProfile = input.profile
			try {
				this.session = openBrowserTerminal(this, {
					dark: input.dark,
					expectedUser: input.profile,
					active: () => !!this.desired?.active && this.desired.focus !== false,
					onStatus: (status) => this.status(status),
				})
			} catch (error) {
				this.status("Connection failed: " + (error instanceof Error ? error.message : String(error)))
			}
		} else {
			if (input.dark !== previous?.dark) this.session?.setTheme(input.dark)
			if (input.active && !previous?.active) this.session?.fitAndFocus(input.focus !== false)
		}
	}
	private status(status: string) {
		this.dispatchEvent(new CustomEvent("terminal-status", { detail: status, bubbles: true }))
	}
}
if (!customElements.get("clara-terminal")) customElements.define("clara-terminal", ClaraTerminal)

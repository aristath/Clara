import { createClaraClient } from "./account"
import { live, type LiveStatus } from "./src/live-client"
import { primaryDestinations, moreDestinations, destinationHref, settingsSections } from "./src/shell/navigation-items"
import { adjacentTerminal, terminalAfterClose, terminalSize } from "./src/shell/terminal-view"
import { createNativeNavigation, type NativeAlpine } from "./navigation"

interface ShellAlpine extends NativeAlpine {
	store(name: string): unknown
	store(name: string, value: object): void
}
type Theme = "light" | "dark"
const themeKey = "mantine-color-scheme-value"
function storedTheme(): Theme {
	try {
		const saved = localStorage.getItem(themeKey)?.trim().toLowerCase()
		if (saved === "light" || saved === "dark") return saved
		if (saved === "auto") return matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light"
	} catch {
		/* Retain a usable default when browser storage is unavailable. */
	}
	return "dark"
}

export function installNativeShell(Alpine: ShellAlpine): void {
	const clara = createClaraClient({
		fetcher: (input, init = {}) =>
			fetch(input, {
				...init,
				signal: AbortSignal.any([AbortSignal.timeout(45000), ...(init.signal ? [init.signal] : [])]),
			}),
	})
	class Shell {
		primary = primaryDestinations
		more = moreDestinations
		path = location.pathname
		theme: Theme = storedTheme()
		themeNotice = ""
		profile: string | null = null
		tabs: { id: number; status: string }[] = []
		activeId = 0
		terminalFocus = true
		nextId = 1
		opened = false
		busy = false
		size = 50
		terminalError = ""
		terminalAuthError = ""
		liveStatus: LiveStatus = live.getStatus()
		private stopActivity: (() => void) | null = null
		private stopReset: (() => void) | null = null
		private stopStatus: (() => void) | null = null
		navigating = false
		navigationError = ""
		navigationTarget = ""
		private version = 0
		private action = 0
		private authRead = 0
		private navigation: ReturnType<typeof createNativeNavigation> | null = null
		private reloading = false
		init() {
			this.applyTheme(this.theme)
			this.navigation = createNativeNavigation(
				Alpine,
				[...this.primary, ...this.more]
					.map((item) => item.to)
					.concat(settingsSections.map((section) => section.href))
					.concat(["/more", "/sessions", "/archive", "/artifacts", "/settings"]),
				{
					loading: (value) => {
						this.navigating = value
					},
					error: (message, target) => {
						this.navigationError = message
						this.navigationTarget = target
					},
					location: (url) => {
						this.path = url.pathname
					},
				},
			)
			const wake = () => {
				if (document.visibilityState === "visible") void this.checkProfile()
			}
			for (const event of ["focus", "online", "pageshow", "clara-authenticated"])
				window.addEventListener(event, wake)
			window.addEventListener("pagehide", () => this.closeAll())
			window.addEventListener("clara-account-changed", (event) => {
				event.preventDefault()
				this.revoke()
			})
			window.addEventListener("storage", (event) => {
				if (event.key === themeKey || event.key === null) this.applyTheme(storedTheme())
			})
			matchMedia("(prefers-color-scheme: dark)").addEventListener("change", () => {
				try {
					if (localStorage.getItem(themeKey) === "auto") this.applyTheme(storedTheme())
				} catch {
					/* Keep the selected tab theme when storage cannot be read. */
				}
			})
			setInterval(wake, 5000)
			void this.checkProfile()
		}
		destination(path: string): string {
			return destinationHref(path, location.href)
		}
		applyTheme(theme: Theme) {
			this.theme = theme
			document.documentElement.dataset.claraTheme = theme
			document.documentElement.style.colorScheme = theme
			window.dispatchEvent(new CustomEvent("clara-theme-changed", { detail: { theme } }))
		}
		toggleTheme() {
			this.applyTheme(this.theme === "dark" ? "light" : "dark")
			try {
				localStorage.setItem(themeKey, this.theme)
				this.themeNotice = ""
			} catch {
				this.themeNotice = "Theme changed for this tab. This browser could not save the preference."
			}
		}
		private revoke() {
			if (this.reloading) return
			this.reloading = true
			this.version++
			this.stopActivity?.()
			this.stopReset?.()
			this.stopStatus?.()
			this.closeAll()
			this.profile = null
			window.dispatchEvent(new CustomEvent("chat-access-revoked", { detail: {} }))
			// Persist owned drafts and remove their unload guards before a mandatory account transition.
			Alpine.mutateDom(() => {
				Alpine.destroyTree(document.body)
				const notice = document.createElement("p"),
					retry = document.createElement("button")
				notice.textContent = "Profile changed. Reloading…"
				notice.style.color = "var(--clara-text)"
				retry.textContent = "Reload"
				retry.style.minHeight = "44px"
				retry.onclick = () => location.reload()
				document.body.replaceChildren(notice, retry)
			})
			location.reload()
		}
		private async authorized(): Promise<string> {
			this.authRead++
			const auth = await clara.auth.status()
			if (!auth.authenticated || !auth.activeUserId) {
				if (this.profile) this.revoke()
				throw Error("Sign in before opening a terminal.")
			}
			if (this.profile && this.profile !== auth.activeUserId) {
				this.revoke()
				throw Error("Profile changed. Open a new terminal after signing in.")
			}
			this.profile = auth.activeUserId
			this.startLive()
			return auth.activeUserId
		}
		private async checkProfile(): Promise<void> {
			if (this.reloading) return
			const version = this.version,
				request = ++this.authRead
			try {
				const auth = await clara.auth.status()
				if (version !== this.version || request !== this.authRead) return
				if (typeof auth.authenticated !== "boolean" || (auth.authenticated && !auth.activeUserId))
					throw Error("Could not confirm the active profile. Retrying automatically.")
				const profile = auth.authenticated ? auth.activeUserId : null
				if (this.profile && this.profile !== profile) {
					this.revoke()
					return
				}
				this.profile = profile ?? null
				this.terminalAuthError = ""
				if (this.profile) this.startLive()
			} catch (error) {
				if (version === this.version && (this.opened || this.tabs.length))
					this.terminalAuthError = error instanceof Error ? error.message : String(error)
			}
		}
		private startLive() {
			if (this.stopActivity) return
			this.stopStatus = live.subscribeStatus(() => {
				this.liveStatus = live.getStatus()
			})
			this.stopActivity = live.subscribeActivity((event) => {
				if (event.type.startsWith("chat.")) window.dispatchEvent(new CustomEvent("chat-sessions-changed"))
			})
			this.stopReset = live.subscribeReset(() => {
				void this.checkProfile().then(() => {
					if (!this.reloading && this.profile) {
						window.dispatchEvent(new CustomEvent("chat-sessions-changed"))
						window.dispatchEvent(new Event("focus"))
					}
				})
			})
			this.liveStatus = live.getStatus()
		}
		private layout() {
			const root = document.documentElement,
				page = document.getElementById("clara-page")
			const wasOpen = root.dataset.terminalOpen === "true",
				scroll = wasOpen ? (page?.scrollTop ?? 0) : window.scrollY
			document.documentElement.dataset.terminalOpen = String(this.opened)
			document.documentElement.style.setProperty(
				"--clara-terminal-height",
				`calc((100dvh - var(--clara-systembar-height, 0px)) * ${this.size / 100})`,
			)
			if (wasOpen !== this.opened && page) {
				if (this.opened) {
					window.scrollTo(0, 0)
					page.scrollTop = scroll
				} else {
					page.scrollTop = 0
					const path = location.href
					requestAnimationFrame(() => {
						if (!this.opened && location.href === path) window.scrollTo(0, scroll)
					})
				}
			}
		}
		private addTab() {
			this.terminalFocus = true
			const id = this.nextId++
			this.opened = true
			this.activeId = id
			this.layout()
			this.tabs.push({ id, status: "Connecting…" })
		}
		async toggleTerminal(): Promise<void> {
			if (this.opened || this.busy) {
				this.hideTerminal()
				return
			}
			await this.prepareTerminal(false)
		}
		async newSession(): Promise<void> {
			if (!this.busy) await this.prepareTerminal(true)
		}
		private async prepareTerminal(newTab: boolean): Promise<void> {
			const version = this.version,
				action = ++this.action
			this.busy = true
			this.terminalError = ""
			try {
				const profile = await this.authorized()
				if (!customElements.get("clara-terminal"))
					await import(/* @vite-ignore */ "/generated/terminal.min.js?attempt=" + action)
				const current = await this.authorized()
				if (version !== this.version || action !== this.action || current !== profile) return
				if (newTab || !this.tabs.length) this.addTab()
				else {
					this.terminalFocus = true
					this.opened = true
					this.layout()
				}
			} catch (error) {
				if (version === this.version && action === this.action)
					this.terminalError = error instanceof Error ? error.message : String(error)
			} finally {
				if (version === this.version && action === this.action) this.busy = false
			}
		}
		hideTerminal() {
			this.action++
			this.busy = false
			this.opened = false
			this.layout()
			document.querySelector<HTMLButtonElement>(".chat-menu-toggle")?.focus()
		}
		selectTab(id: number) {
			this.terminalFocus = true
			if (this.tabs.some((tab) => tab.id === id)) this.activeId = id
		}
		closeTab(id: number) {
			this.activeId = terminalAfterClose(
				this.tabs.map((tab) => tab.id),
				this.activeId,
				id,
			)
			this.tabs = this.tabs.filter((tab) => tab.id !== id)
			if (!this.tabs.length) this.hideTerminal()
		}
		closeAll() {
			for (const terminal of document.querySelectorAll<HTMLElement & { shutdown?: () => void }>("clara-terminal"))
				terminal.shutdown?.()
			this.tabs = []
			this.activeId = 0
			this.hideTerminal()
		}
		navigateTabs(event: KeyboardEvent) {
			const id = adjacentTerminal(
				this.tabs.map((tab) => tab.id),
				this.activeId,
				event.key,
			)
			if (id === undefined) return
			event.preventDefault()
			this.terminalFocus = false
			this.activeId = id
			document.getElementById("terminal-tab-" + id)?.focus()
		}
		resizePointer(event: PointerEvent) {
			const target = event.currentTarget
			if (!(target instanceof HTMLElement) || !target.hasPointerCapture(event.pointerId)) return
			const available =
				innerHeight - (document.querySelector(".clara-systembar")?.getBoundingClientRect().height ?? 0)
			if (available > 0) this.setSize(((available - event.clientY) / available) * 100)
		}
		resizeKeys(event: KeyboardEvent) {
			if (event.key === "ArrowUp" || event.key === "ArrowDown") {
				event.preventDefault()
				this.setSize(this.size + (event.key === "ArrowUp" ? 5 : -5))
			}
		}
		private setSize(value: number) {
			this.size = terminalSize(value)
			this.layout()
		}
		retryNavigation() {
			if (this.navigationTarget) void this.navigation?.navigate(this.navigationTarget)
		}
	}
	Alpine.store("shell", new Shell())
	// Alpine auto-runs only an own init property; call this class through its reactive store.
	const shell = Alpine.store("shell") as Shell
	shell.init()
}

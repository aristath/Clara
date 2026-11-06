export interface NativeAlpine {
	mutateDom(callback: () => void): void
	destroyTree(element: Element): void
	initTree(element: Element): void
}
interface ScrollPosition {
	window: number
	page: number
}
interface Entry {
	href: string
	index: number
	scroll: ScrollPosition
}
interface NavigationHooks {
	loading(value: boolean): void
	error(message: string, retry: string): void
	location(url: URL): void
}
function historyRecord(value: unknown): Record<string, unknown> {
	return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {}
}
function numeric(value: unknown): number | null {
	if (typeof value !== "number" && (typeof value !== "string" || !value.trim())) return null
	const number = Number(value)
	return Number.isFinite(number) ? number : null
}
function historyIndex(value: unknown): number | null {
	const index = numeric(historyRecord(value).claraIndex)
	return index !== null && Number.isSafeInteger(index) ? index : null
}
function historyScroll(value: unknown): ScrollPosition {
	const scroll = historyRecord(historyRecord(value).claraScroll)
	return { window: numeric(scroll.window) ?? 0, page: numeric(scroll.page) ?? 0 }
}
function canLeavePage(): boolean {
	return (
		window.dispatchEvent(new Event("beforeunload", { cancelable: true })) ||
		confirm("Leave this page with unsaved changes?")
	)
}
function draftSignature(page: HTMLElement): string {
	return JSON.stringify(
		[
			...page.querySelectorAll<HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement | HTMLElement>(
				"input,textarea,select,[contenteditable=true]",
			),
		].map((element) => {
			if (element instanceof HTMLInputElement) return [element.name, element.type, element.value, element.checked]
			if (element instanceof HTMLTextAreaElement || element instanceof HTMLSelectElement)
				return [element.name, element.value]
			return element.textContent
		}),
	)
}

/** Keep the native shell and its live terminal while replacing server-rendered page content. */
export function createNativeNavigation(Alpine: NativeAlpine, routes: string[], hooks: NavigationHooks) {
	const host = document.getElementById("clara-page")
	if (!host) throw Error("Native page content is unavailable")
	const page = host
	const previousScrollRestoration = history.scrollRestoration
	history.scrollRestoration = "manual"
	const positions = new Map<number, ScrollPosition>(),
		loadingModules = new Map<string, Promise<void>>(),
		paths = new Set(routes),
		registered = new Set(
			[...document.querySelectorAll<HTMLScriptElement>('script[type="module"]')].map(
				(script) => script.textContent ?? "",
			),
		)
	let index = historyIndex(history.state) ?? 0,
		current: Entry = { href: location.href, index, scroll: { window: window.scrollY, page: page.scrollTop } },
		sequence = 0,
		controller: AbortController | null = null,
		rollbackHref = ""
	const historyState = (position: number, scroll: ScrollPosition) => ({
		...historyRecord(history.state),
		claraIndex: position,
		claraScroll: scroll,
	})
	history.replaceState(historyState(index, current.scroll), "", location.href)
	const supported = (url: URL) =>
		url.origin === location.origin &&
		(paths.has(url.pathname) ||
			url.pathname === "/" ||
			url.pathname === "/app" ||
			(url.pathname.startsWith("/app/") && !/\.[^/]*$/.test(url.pathname)))
	const captureScroll = () => {
		current.scroll = { window: window.scrollY, page: page.scrollTop }
		positions.set(current.index, current.scroll)
	}
	const remember = () => {
		captureScroll()
		if (location.href !== current.href) return
		history.replaceState(historyState(current.index, current.scroll), "", current.href)
	}
	const rollback = () => {
		if (location.href === current.href) return
		const actual = historyIndex(history.state)
		if (actual !== null && actual !== current.index) {
			rollbackHref = current.href
			history.go(current.index - Number(actual))
		} else history.replaceState(historyState(current.index, current.scroll), "", current.href)
	}
	const focusPage = () => {
		const active = document.activeElement
		if (
			active instanceof HTMLElement &&
			active !== document.body &&
			active !== page &&
			active.getClientRects().length &&
			getComputedStyle(active).visibility !== "hidden" &&
			active.matches("input,textarea,select,button,a[href],[tabindex],[contenteditable=true]")
		)
			return
		const heading = page.querySelector<HTMLElement>("h1,main") ?? page
		heading.tabIndex = -1
		heading.focus({ preventScroll: true })
	}
	function register(source: string): Promise<void> {
		if (registered.has(source)) return Promise.resolve()
		const existing = loadingModules.get(source)
		if (existing) return existing
		const promise = (async () => {
			// Blob modules need absolute origins for the templates' root-relative asset imports.
			const module = source.replace(
				/(\b(?:from|import)\s*(?:\(\s*)?["'])(\/(?:vendor|generated)\/[^"']+)(["'])/g,
				(_match: string, before: string, path: string, quote: string) =>
					before + new URL(path, location.href).href + quote,
			)
			const url = URL.createObjectURL(new Blob([module], { type: "text/javascript" }))
			try {
				await import(/* @vite-ignore */ url)
				registered.add(source)
			} finally {
				URL.revokeObjectURL(url)
			}
		})()
		loadingModules.set(source, promise)
		const clear = () => {
			if (loadingModules.get(source) === promise) loadingModules.delete(source)
		}
		void promise.then(clear, clear)
		return promise
	}
	async function navigate(href: string, pop: Entry | null = null): Promise<void> {
		const target = new URL(href, location.href)
		if (!supported(target)) {
			location.assign(target.href)
			return
		}
		controller?.abort()
		controller = null
		const request = ++sequence
		hooks.loading(false)
		if (!pop && target.href === current.href) {
			hooks.error("", "")
			rollback()
			window.dispatchEvent(new CustomEvent("clara-navigated", { detail: { url: target.href } }))
			requestAnimationFrame(() => {
				if (request === sequence) focusPage()
			})
			return
		}
		// A page can handle its own child routes while retaining in-memory drafts.
		// The shell still owns history entries, Back/Forward, and scroll restoration.
		remember()
		const local = new CustomEvent("clara-page-route", { cancelable: true, detail: { url: target.href } })
		if (!window.dispatchEvent(local)) {
			if (pop) index = pop.index
			else {
				index = (historyIndex(history.state) ?? current.index) + 1
				history.pushState(historyState(index, { window: 0, page: 0 }), "", target)
			}
			if (pop && target.href !== location.href) history.replaceState(historyState(index, pop.scroll), "", target)
			current = { href: target.href, index, scroll: pop?.scroll ?? { window: 0, page: 0 } }
			positions.set(index, current.scroll)
			hooks.error("", "")
			hooks.location(target)
			window.dispatchEvent(new CustomEvent("clara-navigated", { detail: { url: target.href } }))
			requestAnimationFrame(() => {
				if (request !== sequence) return
				window.scrollTo(0, current.scroll.window)
				page.scrollTop = current.scroll.page
				focusPage()
			})
			return
		}
		if (!canLeavePage()) {
			rollback()
			return
		}
		const draft = draftSignature(page)
		const abort = new AbortController(),
			signal = AbortSignal.any([abort.signal, AbortSignal.timeout(45000)])
		controller = abort
		hooks.loading(true)
		hooks.error("", "")
		window.dispatchEvent(new CustomEvent("clara-navigation-start", { detail: { url: target.href } }))
		try {
			const response = await fetch(target, { signal, headers: { Accept: "text/html" } })
			if (!response.ok) throw Error("Page could not be loaded (" + response.status + ").")
			const url = new URL(response.url),
				documentPage = new DOMParser().parseFromString(await response.text(), "text/html"),
				next = documentPage.getElementById("clara-page")
			if (!supported(url) || !next) throw Error("This page is not available in the native UI.")
			for (const script of next.querySelectorAll<HTMLScriptElement>("script")) {
				if (script.type === "module") await abortable(register(script.textContent ?? ""), signal)
				script.remove()
			}
			if (request !== sequence || abort.signal.aborted) return
			if (draft !== draftSignature(page) && !canLeavePage()) {
				rollback()
				return
			}
			if (pop) index = pop.index
			else {
				index = (historyIndex(history.state) ?? current.index) + 1
				history.pushState(historyState(index, { window: 0, page: 0 }), "", url)
			}
			if (pop && url.href !== location.href) history.replaceState(historyState(index, pop.scroll), "", url)
			Alpine.mutateDom(() => {
				Alpine.destroyTree(page)
				document.title = documentPage.title
				page.replaceChildren(...next.childNodes)
				Alpine.initTree(page)
			})
			current = { href: url.href, index, scroll: pop?.scroll ?? { window: 0, page: 0 } }
			positions.set(index, current.scroll)
			hooks.location(url)
			window.dispatchEvent(new CustomEvent("clara-navigated", { detail: { url: url.href } }))
			requestAnimationFrame(() => {
				if (request !== sequence) return
				window.scrollTo(0, current.scroll.window)
				page.scrollTop = current.scroll.page
				focusPage()
			})
		} catch (error) {
			if (request !== sequence || abort.signal.aborted) return
			rollback()
			hooks.error(
				(error instanceof Error ? error.message : "Page could not be loaded.") +
					" Your current page and terminal are still open.",
				target.href,
			)
		} finally {
			if (request === sequence) {
				controller = null
				hooks.loading(false)
			}
		}
	}
	const click = (event: MouseEvent) => {
		if (
			event.defaultPrevented ||
			event.button !== 0 ||
			event.ctrlKey ||
			event.metaKey ||
			event.shiftKey ||
			event.altKey
		)
			return
		const link = event.target instanceof Element ? event.target.closest<HTMLAnchorElement>("a[href]") : null
		if (!link || link.hasAttribute("download") || (link.target && link.target !== "_self")) return
		const url = new URL(link.href, location.href)
		if (!supported(url) || (url.hash && url.pathname === location.pathname && url.search === location.search))
			return
		event.preventDefault()
		void navigate(url.href)
	}
	const pop = (event: PopStateEvent) => {
		if (rollbackHref === location.href) {
			rollbackHref = ""
			return
		}
		rollbackHref = ""
		const position = historyIndex(event.state) ?? current.index
		void navigate(location.href, {
			href: location.href,
			index: position,
			scroll: positions.get(position) ?? historyScroll(event.state),
		})
	}
	const request = (event: Event) => {
		const href = (event as CustomEvent<{ url?: string }>).detail?.url
		if (href) void navigate(href)
	}
	const sync = () => {
		current = { ...current, href: location.href }
		hooks.location(new URL(location.href))
	}
	window.addEventListener("scroll", captureScroll, { passive: true })
	page.addEventListener("scroll", captureScroll, { passive: true })
	document.addEventListener("click", click)
	window.addEventListener("popstate", pop)
	window.addEventListener("clara-navigate", request)
	window.addEventListener("clara-location-updated", sync)
	return {
		navigate,
		dispose() {
			history.scrollRestoration = previousScrollRestoration
			sequence++
			controller?.abort()
			window.removeEventListener("scroll", captureScroll)
			page.removeEventListener("scroll", captureScroll)
			document.removeEventListener("click", click)
			window.removeEventListener("popstate", pop)
			window.removeEventListener("clara-navigate", request)
			window.removeEventListener("clara-location-updated", sync)
		},
	}
}

function abortable<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
	const error = () => {
		const reason: unknown = signal.reason
		return reason instanceof Error ? reason : new DOMException("Navigation cancelled", "AbortError")
	}
	if (signal.aborted) return Promise.reject(error())
	return new Promise((resolve, reject) => {
		const abort = () => reject(error())
		signal.addEventListener("abort", abort, { once: true })
		void promise.then(resolve, reject).finally(() => signal.removeEventListener("abort", abort))
	})
}

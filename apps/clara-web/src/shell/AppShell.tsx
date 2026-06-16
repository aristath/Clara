import type { ReactNode } from "react"
import { useState } from "react"
import { NavDrawer } from "./NavDrawer"
import { TopBar } from "./TopBar"
import "./shell.css"

export interface AppShellProps {
	title: string
	dark: boolean
	currentPath: string
	onToggleTheme: () => void
	/** Returns false to veto navigation (e.g. unsaved changes), keeping the drawer open. */
	onNavigate: (to: string) => boolean
	children: ReactNode
}

/**
 * Mobile-first app frame: a fixed top bar, a left navigation drawer, and the
 * routed content. Owns only the drawer open/close state; theme and navigation
 * decisions live at the composition root.
 */
export function AppShell({ title, dark, currentPath, onToggleTheme, onNavigate, children }: AppShellProps) {
	const [navOpen, setNavOpen] = useState(false)

	function handleNavigate(to: string) {
		const navigated = onNavigate(to)
		if (navigated !== false) setNavOpen(false)
	}

	return (
		<div className="app-frame">
			<TopBar title={title} dark={dark} onOpenNav={() => setNavOpen(true)} onToggleTheme={onToggleTheme} />
			<NavDrawer
				opened={navOpen}
				onClose={() => setNavOpen(false)}
				currentPath={currentPath}
				onNavigate={handleNavigate}
			/>
			<main className="main app-main">{children}</main>
		</div>
	)
}

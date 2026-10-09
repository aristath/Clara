import type { ReactNode } from "react"
import { useState } from "react"
import { SetHeaderActionsProvider } from "./header-actions"
import { NavDrawer } from "./NavDrawer"
import { ClaraPresence } from "./ClaraPresence"
import { TopBar } from "./TopBar"
import "./shell.css"

export interface AppShellProps {
	title: string
	dark: boolean
	currentPath: string
	onToggleTheme: () => void
	/** Returns false to veto navigation (e.g. unsaved changes), keeping the drawer open. */
	onNavigate: (to: string) => boolean
	/** Feature content for the drawer (e.g. chat recents); receives a drawer-close callback. */
	renderDrawerExtra?: (close: () => void) => ReactNode
	children: ReactNode
}

/**
 * Mobile-first app frame: a fixed top bar, a left navigation drawer, and the
 * routed content. Owns only the drawer open/close state; theme and navigation
 * decisions live at the composition root.
 */
export function AppShell({
	title,
	dark,
	currentPath,
	onToggleTheme,
	onNavigate,
	renderDrawerExtra,
	children,
}: AppShellProps) {
	const [navOpen, setNavOpen] = useState(false)
	const [headerActions, setHeaderActions] = useState<ReactNode>(null)
	const closeNav = () => setNavOpen(false)

	function handleNavigate(to: string) {
		const navigated = onNavigate(to)
		if (navigated !== false) closeNav()
	}

	return (
		<div className="app-frame">
			<TopBar
				title={title}
				presence={<ClaraPresence />}
				dark={dark}
				onOpenNav={() => setNavOpen(true)}
				onToggleTheme={onToggleTheme}
				actions={headerActions}
			/>
			<NavDrawer
				opened={navOpen}
				onClose={closeNav}
				currentPath={currentPath}
				onNavigate={handleNavigate}
				extra={renderDrawerExtra?.(closeNav)}
			/>
			<SetHeaderActionsProvider value={setHeaderActions}>
				<main className="main app-main">{children}</main>
			</SetHeaderActionsProvider>
		</div>
	)
}

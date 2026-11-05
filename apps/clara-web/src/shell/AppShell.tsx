import { LiveConnectionStatus } from "../LiveConnection"
import type { ReactNode, PointerEvent } from "react"
import { lazy, Suspense, useRef, useState } from "react"
import { SetHeaderActionsProvider } from "./header-actions"
import { NavDrawer } from "./NavDrawer"
import { TopBar } from "./TopBar"
import { SystemBar } from "./SystemBar"
import { terminalSize as clampTerminalSize } from "./terminal-view"
import "./shell.css"

const TerminalPane = lazy(() => import("./TerminalPane"))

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
 * routed content with an optional terminal split. Owns drawer and terminal state; theme and navigation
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
	const [terminalOpen, setTerminalOpen] = useState(false)
	const [terminalStarted, setTerminalStarted] = useState(false)
	const [terminalSize, setTerminalSize] = useState(50)
	const workspace = useRef<HTMLDivElement>(null)
	const [headerActions, setHeaderActions] = useState<ReactNode>(null)
	const closeNav = () => setNavOpen(false)

	function handleNavigate(to: string) {
		const navigated = onNavigate(to)
		if (navigated !== false) closeNav()
	}

	function resizeTerminal(event: PointerEvent<HTMLDivElement>) {
		const bounds = workspace.current?.getBoundingClientRect()
		if (bounds) setTerminalSize(clampTerminalSize(((bounds.bottom - event.clientY) / bounds.height) * 100))
	}

	return (
		<div className={`app-frame${terminalOpen ? " terminal-open" : ""}`}>
			<TopBar
				title={title}
				connection={<LiveConnectionStatus />}
				dark={dark}
				onOpenNav={() => setNavOpen(true)}
				onToggleTheme={onToggleTheme}
				onToggleTerminal={() => {
					setTerminalStarted(true)
					setTerminalOpen((open) => !open)
				}}
				terminalOpen={terminalOpen}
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
				<div
					ref={workspace}
					className="app-workspace"
					style={
						terminalOpen
							? {
									gridTemplateRows: `minmax(0, ${100 - terminalSize}fr) 8px minmax(0, ${terminalSize}fr)`,
								}
							: undefined
					}
				>
					<main className="main app-main">{children}</main>
					{terminalOpen && (
						<>
							<div
								className="terminal-divider"
								role="separator"
								tabIndex={0}
								aria-label="Resize terminal"
								aria-orientation="horizontal"
								aria-controls="app-terminal"
								aria-valuemin={20}
								aria-valuemax={80}
								aria-valuenow={Math.round(terminalSize)}
								onPointerDown={(event) => {
									event.preventDefault()
									event.currentTarget.setPointerCapture(event.pointerId)
								}}
								onPointerMove={(event) => {
									if (event.currentTarget.hasPointerCapture(event.pointerId)) resizeTerminal(event)
								}}
								onPointerUp={(event) => event.currentTarget.releasePointerCapture(event.pointerId)}
								onKeyDown={(event) => {
									if (event.key === "ArrowUp" || event.key === "ArrowDown") {
										event.preventDefault()
										setTerminalSize((size) =>
											clampTerminalSize(size + (event.key === "ArrowUp" ? 5 : -5)),
										)
									}
								}}
							/>
						</>
					)}
					{terminalStarted && (
						<Suspense
							fallback={
								terminalOpen ? (
									<section className="terminal-pane" aria-label="Terminal">
										Loading terminal…
									</section>
								) : null
							}
						>
							<TerminalPane dark={dark} visible={terminalOpen} onHide={() => setTerminalOpen(false)} />
						</Suspense>
					)}
				</div>
			</SetHeaderActionsProvider>
			<SystemBar />
		</div>
	)
}

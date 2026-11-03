import { Menu as MenuIcon, Moon, Sun, TerminalSquare } from "lucide-react"
import type { ReactNode } from "react"
import { Heading, IconButton } from "@/ui"

export interface TopBarProps {
	title: string
	dark: boolean
	onOpenNav: () => void
	onToggleTheme: () => void
	onToggleTerminal?: () => void
	terminalOpen?: boolean
	/** Screen-specific actions, rendered left of the theme toggle. */
	actions?: ReactNode
	connection?: ReactNode
}

/**
 * Minimal fixed top bar: drawer toggle + screen title on the left; the active
 * screen's actions plus the theme toggle on the right. Branding lives in the drawer.
 */
export function TopBar({
	title,
	dark,
	onOpenNav,
	onToggleTheme,
	onToggleTerminal,
	terminalOpen,
	actions,
	connection,
}: TopBarProps) {
	return (
		<header className="app-topbar">
			<div className="app-topbar-lead">
				<IconButton aria-label="Open navigation" onClick={onOpenNav}>
					<MenuIcon size={20} />
				</IconButton>
				<div className="app-topbar-titles">
					{title ? <Heading level={1}>{title}</Heading> : null}
					{connection}
				</div>
			</div>
			<div className="app-topbar-actions">
				{actions}
				{onToggleTerminal && (
					<IconButton
						aria-label={terminalOpen ? "Hide terminal" : "Open terminal"}
						aria-pressed={terminalOpen}
						onClick={onToggleTerminal}
						variant={terminalOpen ? "light" : "subtle"}
					>
						<TerminalSquare size={18} />
					</IconButton>
				)}
				<IconButton aria-label={dark ? "Light mode" : "Dark mode"} onClick={onToggleTheme}>
					{dark ? <Sun size={18} /> : <Moon size={18} />}
				</IconButton>
			</div>
		</header>
	)
}

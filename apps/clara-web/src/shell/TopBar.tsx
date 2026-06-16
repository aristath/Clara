import { Menu as MenuIcon, Moon, Sun } from "lucide-react"
import { Heading, IconButton } from "@/ui"

export interface TopBarProps {
	title: string
	dark: boolean
	onOpenNav: () => void
	onToggleTheme: () => void
}

/**
 * Fixed top bar: drawer toggle on the left, Clara's live avatar + title in the
 * middle, theme toggle on the right. Theme state is passed in so the bar stays
 * a pure presentational component.
 */
export function TopBar({ title, dark, onOpenNav, onToggleTheme }: TopBarProps) {
	return (
		<header className="app-topbar">
			<IconButton aria-label="Open navigation" onClick={onOpenNav}>
				<MenuIcon size={20} />
			</IconButton>
			<div className="app-topbar-brand">
				<iframe
					key={dark ? "dark" : "light"}
					className="app-topbar-avatar"
					src={`/api/avatar/embed?theme=${dark ? "dark" : "light"}`}
					title="Clara"
					aria-hidden="true"
					tabIndex={-1}
					scrolling="no"
				/>
				<Heading level={1}>{title}</Heading>
			</div>
			<IconButton aria-label={dark ? "Light mode" : "Dark mode"} onClick={onToggleTheme}>
				{dark ? <Sun size={18} /> : <Moon size={18} />}
			</IconButton>
		</header>
	)
}

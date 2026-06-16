import { MoreHorizontal } from "lucide-react"
import type { ReactNode } from "react"
import { Heading, Sheet } from "@/ui"
import { ProfileSwitcher } from "../components/ProfileSwitcher"
import { NavRow } from "./NavRow"
import { PRIMARY_NAV } from "./nav-items"

export interface NavDrawerProps {
	opened: boolean
	onClose: () => void
	currentPath: string
	dark: boolean
	onNavigate: (to: string) => void
	/** Feature-supplied content rendered below the primary nav (e.g. chat recents). */
	extra?: ReactNode
}

/**
 * Left navigation drawer. Top holds the thumb-reachable primary destinations
 * plus a "More" entry to everything else; the recents (chat history) list is
 * added once session state is lifted out of the Chat route.
 */
export function NavDrawer({ opened, onClose, currentPath, dark, onNavigate, extra }: NavDrawerProps) {
	return (
		<Sheet opened={opened} onClose={onClose} position="left" size="18rem" className="nav-drawer">
			<div className="nav-drawer-body">
				<div className="nav-drawer-head">
					<div className="nav-drawer-brand">
						<iframe
							key={dark ? "dark" : "light"}
							className="nav-drawer-avatar"
							src={`/api/avatar/embed?theme=${dark ? "dark" : "light"}`}
							title="Clara"
							aria-hidden="true"
							tabIndex={-1}
							scrolling="no"
						/>
						<Heading level={1}>Clara</Heading>
					</div>
					<ProfileSwitcher />
				</div>
				<nav className="nav-drawer-nav" aria-label="Primary navigation">
					{PRIMARY_NAV.map((item) => (
						<NavRow
							key={item.to}
							icon={item.icon}
							label={item.label}
							active={currentPath === item.to}
							onClick={() => onNavigate(item.to)}
						/>
					))}
					<NavRow
						icon={MoreHorizontal}
						label="More"
						active={currentPath === "/more"}
						onClick={() => onNavigate("/more")}
					/>
				</nav>
				{extra ? <div className="nav-drawer-extra">{extra}</div> : null}
			</div>
		</Sheet>
	)
}

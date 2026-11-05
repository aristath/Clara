import { useLocation, useNavigate } from "react-router"
import { NavRow } from "./NavRow"
import { MORE_NAV } from "./nav-items"

/**
 * The "More" destination: a full-screen list of every route that isn't promoted
 * to the drawer's primary section. Keeps all screens reachable on mobile.
 */
export function MoreScreen() {
	const navigate = useNavigate()
	const location = useLocation()
	const songya = new URL("/", window.location.href)
	songya.protocol = "http:"
	songya.port = "8664"
	return (
		<div className="more-screen">
			{MORE_NAV.map((item) => (
				<NavRow
					key={item.to}
					icon={item.icon}
					label={item.label}
					href={item.to === "/memory" ? songya.href : undefined}
					active={location.pathname === item.to}
					onClick={() => void navigate(item.to)}
				/>
			))}
		</div>
	)
}

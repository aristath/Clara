import { LiveRecovery } from "./LiveConnection"
import { useMantineColorScheme } from "@mantine/core"
import { lazy, Suspense } from "react"
import { Navigate, Route, Routes, useLocation, useNavigate } from "react-router"
import { LoadingPane } from "./components/DataState"
import { RouteErrorBoundary, RouteLoaded } from "./components/RouteErrorBoundary"
import { confirmDiscardSettingsChanges } from "./dirty-state"
import { Recents } from "./features/chat/sessions/Recents"
import { SessionProvider } from "./features/chat/session-context"
import { AppShell } from "./shell/AppShell"
import { MoreScreen } from "./shell/MoreScreen"
import { MORE_NAV, PRIMARY_NAV } from "./shell/nav-items"

const NAV_TITLES = new Map([...PRIMARY_NAV, ...MORE_NAV].map((item) => [item.to, item.label]))

function titleForPath(path: string): string {
	if (path === "/" || path === "/chat") return "" // chat is the conversation; no header title
	if (path === "/more") return "More"
	return NAV_TITLES.get(path) ?? ""
}

const Chat = lazy(() => import("./routes/Chat").then((module) => ({ default: module.Chat })))
const MediaLibrary = lazy(() => import("./routes/MediaLibrary").then((module) => ({ default: module.MediaLibrary })))
const Diagnostics = lazy(() => import("./routes/Diagnostics").then((module) => ({ default: module.Diagnostics })))
const Overview = lazy(() => import("./routes/Overview").then((module) => ({ default: module.Overview })))
const Playbooks = lazy(() => import("./routes/Playbooks").then((module) => ({ default: module.Playbooks })))
const Runs = lazy(() => import("./routes/Runs").then((module) => ({ default: module.Runs })))
const SettingsView = lazy(() => import("./routes/SettingsView").then((module) => ({ default: module.SettingsView })))
const Profile = lazy(() => import("./routes/Profile").then((module) => ({ default: module.Profile })))
const FilesView = lazy(() => import("./routes/FilesView").then((module) => ({ default: module.FilesView })))
const MemoryView = lazy(() => import("./routes/MemoryView").then((module) => ({ default: module.MemoryView })))
const CalendarView = lazy(() => import("./routes/CalendarView").then((module) => ({ default: module.CalendarView })))
const TodosView = lazy(() => import("./routes/TodosView").then((module) => ({ default: module.TodosView })))
const Skills = lazy(() => import("./routes/Skills").then((module) => ({ default: module.Skills })))
const Desktop = lazy(() => import("./routes/Desktop").then((module) => ({ default: module.Desktop })))
const Connect = lazy(() => import("./routes/Connect").then((module) => ({ default: module.Connect })))

export function App() {
	const location = useLocation()
	const navigate = useNavigate()
	const { colorScheme, setColorScheme } = useMantineColorScheme()
	const dark = colorScheme === "dark"

	function navigateTo(to: string): boolean {
		if (location.pathname === to) return true
		if (location.pathname === "/settings" && !confirmDiscardSettingsChanges()) return false
		void navigate(to)
		return true
	}

	return (
		<SessionProvider>
			<LiveRecovery />
			<AppShell
				title={titleForPath(location.pathname)}
				dark={dark}
				currentPath={location.pathname}
				onToggleTheme={() => setColorScheme(dark ? "light" : "dark")}
				onNavigate={navigateTo}
				renderDrawerExtra={(close) => <Recents onAfterSelect={close} />}
			>
				<RouteErrorBoundary path={location.pathname}>
					<Suspense fallback={<LoadingPane label="Loading view" />}>
						<Routes>
							<Route path="/" element={<Navigate to="/chat" replace />} />
							<Route path="/chat" element={<Chat />} />
							<Route path="/overview" element={<Overview />} />
							<Route path="/sessions" element={<Navigate to="/chat" replace />} />
							<Route path="/archive" element={<Navigate to="/chat" replace />} />
							<Route path="/playbooks" element={<Playbooks />} />
							<Route path="/runs" element={<Runs />} />
							<Route path="/files" element={<FilesView />} />
							<Route path="/media" element={<MediaLibrary />} />
							<Route path="/artifacts" element={<Navigate to="/media" replace />} />
							<Route path="/profile" element={<Profile />} />
							<Route path="/settings" element={<SettingsView />} />
							<Route path="/memory" element={<MemoryView />} />
							<Route path="/calendar" element={<CalendarView />} />
							<Route path="/todos" element={<TodosView />} />
							<Route path="/skills" element={<Skills />} />
							<Route path="/connect" element={<Connect />} />
							<Route path="/desktop" element={<Desktop />} />
							<Route path="/diagnostics" element={<Diagnostics />} />
							<Route path="/more" element={<MoreScreen />} />
							<Route path="*" element={<Navigate to="/overview" replace />} />
						</Routes>
						<RouteLoaded path={location.pathname} />
					</Suspense>
				</RouteErrorBoundary>
			</AppShell>
		</SessionProvider>
	)
}

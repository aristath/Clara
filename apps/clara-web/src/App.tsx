import {
	ActionIcon,
	AppShell,
	Burger,
	Divider,
	Group,
	NavLink,
	ScrollArea,
	Stack,
	Text,
	Title,
	Tooltip,
	useMantineColorScheme,
} from "@mantine/core"
import { useDisclosure } from "@mantine/hooks"
import {
	Activity,
	Brain,
	CalendarDays,
	MessageSquareText,
	Files,
	Gauge,
	Images,
	ListChecks,
	ListTodo,
	Moon,
	PlaySquare,
	Settings,
	SmilePlus,
	Sparkles,
	Sun,
	UserCog,
} from "lucide-react"
import { lazy, Suspense } from "react"
import { Navigate, Route, Routes, useLocation, useNavigate } from "react-router"
import { LoadingPane } from "./components/DataState"
import { confirmDiscardSettingsChanges } from "./dirty-state"

const Chat = lazy(() => import("./routes/Chat").then((module) => ({ default: module.Chat })))
const Artifacts = lazy(() => import("./routes/Artifacts").then((module) => ({ default: module.Artifacts })))
const Avatar = lazy(() => import("./routes/Avatar").then((module) => ({ default: module.Avatar })))
const Diagnostics = lazy(() => import("./routes/Diagnostics").then((module) => ({ default: module.Diagnostics })))
const Overview = lazy(() => import("./routes/Overview").then((module) => ({ default: module.Overview })))
const Tasks = lazy(() => import("./routes/Tasks").then((module) => ({ default: module.Tasks })))
const Runs = lazy(() => import("./routes/Runs").then((module) => ({ default: module.Runs })))
const SettingsView = lazy(() => import("./routes/SettingsView").then((module) => ({ default: module.SettingsView })))
const Profile = lazy(() => import("./routes/Profile").then((module) => ({ default: module.Profile })))
const FilesView = lazy(() => import("./routes/FilesView").then((module) => ({ default: module.FilesView })))
const MemoryView = lazy(() => import("./routes/MemoryView").then((module) => ({ default: module.MemoryView })))
const CalendarView = lazy(() => import("./routes/CalendarView").then((module) => ({ default: module.CalendarView })))
const TodosView = lazy(() => import("./routes/TodosView").then((module) => ({ default: module.TodosView })))
const Skills = lazy(() => import("./routes/Skills").then((module) => ({ default: module.Skills })))
const ProfileSwitcher = lazy(() =>
	import("./components/ProfileSwitcher").then((module) => ({ default: module.ProfileSwitcher })),
)

interface NavItem {
	to: string
	label: string
	icon: typeof Gauge
	disabled?: boolean
}

const primaryNavItems: NavItem[] = [
	{ to: "/chat", label: "Chat", icon: MessageSquareText },
	{ to: "/overview", label: "Overview", icon: Gauge },
	{ to: "/profile", label: "Profile", icon: UserCog },
] as const

const advancedNavItems: NavItem[] = [
	{ to: "/todos", label: "Todos", icon: ListTodo },
	{ to: "/tasks", label: "Tasks", icon: ListChecks },
	{ to: "/runs", label: "Runs", icon: PlaySquare },
	{ to: "/files", label: "Files", icon: Files },
	{ to: "/artifacts", label: "Artifacts", icon: Images },
	{ to: "/avatar", label: "Avatar", icon: SmilePlus },
	{ to: "/settings", label: "Settings", icon: Settings },
	{ to: "/memory", label: "Memory", icon: Brain },
	{ to: "/calendar", label: "Calendar", icon: CalendarDays },
	{ to: "/skills", label: "Skills", icon: Sparkles },
	{ to: "/diagnostics", label: "Diagnostics", icon: Activity },
] as const

export function App() {
	const [opened, { toggle, close }] = useDisclosure()
	const location = useLocation()
	const navigate = useNavigate()
	const { colorScheme, setColorScheme } = useMantineColorScheme()
	const dark = colorScheme === "dark"

	function navigateTo(to: string) {
		if (location.pathname === to) {
			close()
			return
		}
		if (location.pathname === "/settings" && !confirmDiscardSettingsChanges()) return
		void navigate(to)
		close()
	}

	function renderNavItems(items: readonly NavItem[]) {
		return items.map((item) => {
			const Icon = item.icon
			const active = location.pathname === item.to || (location.pathname === "/" && item.to === "/overview")
			return (
				<NavLink
					key={item.to}
					label={item.label}
					leftSection={<Icon size={17} strokeWidth={1.8} />}
					active={active}
					disabled={item.disabled}
					onClick={() => {
						if (!item.disabled) {
							navigateTo(item.to)
						}
					}}
					className="nav-item"
				/>
			)
		})
	}

	return (
		<AppShell header={{ height: 56 }} padding="md">
			<AppShell.Header className="topbar">
				<Group h="100%" px="md" justify="space-between" wrap="nowrap">
					<Group gap="sm" wrap="nowrap">
						<Burger aria-label="Open navigation" opened={opened} onClick={toggle} size="sm" />
						<Group gap="xs" wrap="nowrap">
							<iframe
								key={dark ? "dark" : "light"}
								className="header-avatar"
								src={`/api/avatar/embed?theme=${dark ? "dark" : "light"}`}
								title="Clara"
								aria-hidden="true"
								tabIndex={-1}
								scrolling="no"
							/>
							<div>
								<Title order={1} className="brand-title">
									Clara
								</Title>
								<Text size="xs" c="dimmed" visibleFrom="xs">
									runtime console
								</Text>
							</div>
						</Group>
					</Group>
					<Group gap="xs" wrap="nowrap">
						<Suspense fallback={null}>
							<ProfileSwitcher />
						</Suspense>
						<Tooltip label={dark ? "Light mode" : "Dark mode"}>
							<ActionIcon
								aria-label={dark ? "Light mode" : "Dark mode"}
								onClick={() => setColorScheme(dark ? "light" : "dark")}
							>
								{dark ? <Sun size={16} /> : <Moon size={16} />}
							</ActionIcon>
						</Tooltip>
					</Group>
				</Group>
			</AppShell.Header>

			{opened ? (
				<>
					<button className="nav-scrim" type="button" aria-label="Close navigation" onClick={close} />
					<nav className="nav-popover" aria-label="Navigation">
						<ScrollArea h="100%">
							<Stack gap="xs">
								<Stack gap={4}>{renderNavItems(primaryNavItems)}</Stack>
								<Divider my="xs" />
								<Text className="nav-section-label">Advanced</Text>
								<Stack gap={4}>{renderNavItems(advancedNavItems)}</Stack>
							</Stack>
						</ScrollArea>
					</nav>
				</>
			) : null}

			<AppShell.Main className="main">
				<Suspense fallback={<LoadingPane label="Loading view" />}>
					<Routes>
						<Route path="/" element={<Navigate to="/chat" replace />} />
						<Route path="/chat" element={<Chat />} />
						<Route path="/overview" element={<Overview />} />
						<Route path="/sessions" element={<Navigate to="/chat" replace />} />
						<Route path="/archive" element={<Navigate to="/chat" replace />} />
						<Route path="/tasks" element={<Tasks />} />
						<Route path="/runs" element={<Runs />} />
						<Route path="/files" element={<FilesView />} />
						<Route path="/artifacts" element={<Artifacts />} />
						<Route path="/avatar" element={<Avatar />} />
						<Route path="/profile" element={<Profile />} />
						<Route path="/settings" element={<SettingsView />} />
						<Route path="/memory" element={<MemoryView />} />
						<Route path="/calendar" element={<CalendarView />} />
						<Route path="/todos" element={<TodosView />} />
						<Route path="/skills" element={<Skills />} />
						<Route path="/diagnostics" element={<Diagnostics />} />
						<Route path="*" element={<Navigate to="/overview" replace />} />
					</Routes>
				</Suspense>
			</AppShell.Main>
		</AppShell>
	)
}

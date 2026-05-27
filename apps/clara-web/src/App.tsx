import {
	ActionIcon,
	AppShell,
	Burger,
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
	ChevronDown,
	MessageSquareText,
	Files,
	Gauge,
	Images,
	ListChecks,
	Moon,
	PlaySquare,
	Settings,
	SmilePlus,
	SlidersHorizontal,
	Sparkles,
	Sun,
	TerminalSquare,
	UserCog,
} from "lucide-react"
import { lazy, Suspense, useEffect, useState } from "react"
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
const Skills = lazy(() => import("./routes/Skills").then((module) => ({ default: module.Skills })))
const ProfileSwitcher = lazy(() => import("./components/ProfileSwitcher").then((module) => ({ default: module.ProfileSwitcher })))

type NavItem = {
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
	{ to: "/tasks", label: "Tasks", icon: ListChecks },
	{ to: "/runs", label: "Runs", icon: PlaySquare },
	{ to: "/files", label: "Files", icon: Files },
	{ to: "/artifacts", label: "Artifacts", icon: Images },
	{ to: "/avatar", label: "Avatar", icon: SmilePlus },
	{ to: "/settings", label: "Settings", icon: Settings },
	{ to: "/memory", label: "Memory", icon: Brain },
	{ to: "/skills", label: "Skills", icon: Sparkles },
	{ to: "/diagnostics", label: "Diagnostics", icon: Activity },
] as const

export function App() {
	const [opened, { toggle, close }] = useDisclosure()
	const location = useLocation()
	const navigate = useNavigate()
	const { colorScheme, setColorScheme } = useMantineColorScheme()
	const dark = colorScheme === "dark"
	const advancedActive = advancedNavItems.some((item) => location.pathname === item.to)
	const [advancedOpen, setAdvancedOpen] = useState(advancedActive)

	useEffect(() => {
		setAdvancedOpen(advancedActive)
	}, [advancedActive, location.pathname])

	function navigateTo(to: string) {
		if (location.pathname === to) {
			close()
			return
		}
		if (location.pathname === "/settings" && !confirmDiscardSettingsChanges()) return
		navigate(to)
		close()
	}

	return (
		<AppShell
			header={{ height: 56 }}
			navbar={{ width: 236, breakpoint: "sm", collapsed: { mobile: !opened } }}
			padding="md"
		>
			<AppShell.Header className="topbar">
				<Group h="100%" px="md" justify="space-between" wrap="nowrap">
					<Group gap="sm" wrap="nowrap">
						<Burger opened={opened} onClick={toggle} hiddenFrom="sm" size="sm" />
						<Group gap="xs" wrap="nowrap">
							<TerminalSquare size={22} strokeWidth={1.8} />
							<div>
								<Title order={1} className="brand-title">Clara</Title>
								<Text size="xs" c="dimmed" visibleFrom="xs">runtime console</Text>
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

			<AppShell.Navbar p="sm" className="navbar">
				<ScrollArea className="navbar-scroll">
					<Stack gap={4}>
						{primaryNavItems.map((item) => {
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
						})}
					</Stack>
				</ScrollArea>
				<div className="advanced-nav">
					<NavLink
						label="Advanced"
						leftSection={<SlidersHorizontal size={17} strokeWidth={1.8} />}
						rightSection={
							<ChevronDown
								size={15}
								strokeWidth={1.8}
								className={advancedOpen ? "advanced-chevron open" : "advanced-chevron"}
							/>
						}
						active={advancedActive}
						onClick={() => setAdvancedOpen((open) => !open)}
						className="nav-item"
					/>
					{advancedOpen ? (
						<Stack gap={2} mt={4} className="advanced-nav-children">
							{advancedNavItems.map((item) => {
								const Icon = item.icon
								return (
									<NavLink
										key={item.to}
										label={item.label}
										leftSection={<Icon size={16} strokeWidth={1.8} />}
										active={location.pathname === item.to}
										disabled={item.disabled}
										onClick={() => {
											if (!item.disabled) {
												navigateTo(item.to)
											}
										}}
										className="nav-item advanced-nav-item"
									/>
								)
							})}
						</Stack>
					) : null}
				</div>
			</AppShell.Navbar>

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
						<Route path="/skills" element={<Skills />} />
						<Route path="/diagnostics" element={<Diagnostics />} />
						<Route path="*" element={<Navigate to="/overview" replace />} />
					</Routes>
				</Suspense>
			</AppShell.Main>
		</AppShell>
	)
}

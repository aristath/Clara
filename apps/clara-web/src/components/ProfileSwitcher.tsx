import { Button, Menu } from "@mantine/core"
import { useMutation, useQuery } from "@tanstack/react-query"
import { LogOut, UserCog, UserRound } from "lucide-react"
import { useNavigate } from "react-router"
import { clara } from "../client"
import { queryKeys } from "../query-keys"
import { writeStoredActiveSessionId } from "../session-storage"

export function ProfileSwitcher() {
	const navigate = useNavigate()
	const usersQuery = useQuery({
		queryKey: queryKeys.users,
		queryFn: () => clara.users.list(),
	})
	const logout = useMutation({
		mutationFn: () => clara.auth.logout(),
		onSuccess: () => {
			writeStoredActiveSessionId(null)
			window.location.reload()
		},
	})
	const users = usersQuery.data?.users ?? []
	const activeUserId = usersQuery.data?.activeUserId ?? null
	const activeUser = users.find((user) => user.id === activeUserId)

	return (
		<Menu position="bottom-end" withinPortal>
			<Menu.Target>
				<Button
					variant="subtle"
					leftSection={<UserRound size={14} />}
					size="xs"
					loading={usersQuery.isLoading}
					disabled={logout.isPending}
				>
					{activeUser?.label ?? activeUserId ?? "Profile"}
				</Button>
			</Menu.Target>
			<Menu.Dropdown>
				<Menu.Item leftSection={<UserCog size={14} />} onClick={() => navigate("/profile")}>
					Profile
				</Menu.Item>
				<Menu.Item leftSection={<LogOut size={14} />} color="red" onClick={() => logout.mutate()}>
					Logout
				</Menu.Item>
			</Menu.Dropdown>
		</Menu>
	)
}

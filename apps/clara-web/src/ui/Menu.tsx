import { Menu as MantineMenu } from "@mantine/core"
import type { ReactNode } from "react"

/**
 * Proxy over Mantine's compound Menu. Callers describe the menu declaratively
 * with an `items` array instead of composing Menu.Target / Menu.Dropdown /
 * Menu.Item by hand, so the compound shape stays contained in this file.
 */

export type MenuItemTone = "default" | "danger"

export interface MenuItem {
	key: string
	label: string
	icon?: ReactNode
	onClick?: () => void
	tone?: MenuItemTone
	disabled?: boolean
}

export interface MenuProps {
	trigger: ReactNode
	items: MenuItem[]
	label?: string
}

export function Menu({ trigger, items, label }: MenuProps) {
	return (
		<MantineMenu position="bottom-end" withinPortal>
			<MantineMenu.Target>{trigger}</MantineMenu.Target>
			<MantineMenu.Dropdown>
				{label ? <MantineMenu.Label>{label}</MantineMenu.Label> : null}
				{items.map((item) => (
					<MantineMenu.Item
						key={item.key}
						leftSection={item.icon}
						color={item.tone === "danger" ? "red" : undefined}
						disabled={item.disabled}
						onClick={item.onClick}
					>
						{item.label}
					</MantineMenu.Item>
				))}
			</MantineMenu.Dropdown>
		</MantineMenu>
	)
}

import { Popover } from "@mantine/core"
import { useState, type ReactNode } from "react"

/** Phrasing content in the paragraph; the expanded payload lives in a portal. */
export function ToolReceipt({
	label,
	children,
	className = "",
	failed = false,
}: {
	label: ReactNode
	children: ReactNode
	className?: string
	failed?: boolean
}) {
	const [opened, setOpened] = useState(false)
	return (
		<Popover
			opened={opened}
			onChange={setOpened}
			withinPortal
			position="bottom-start"
			trapFocus
			transitionProps={{ duration: 0 }}
		>
			<Popover.Target>
				<button
					type="button"
					className={`tool-details ${className}${failed ? " error" : ""}`}
					aria-expanded={opened}
					onClick={() => setOpened(!opened)}
					onKeyDown={(event) => {
						if (event.key === "Escape") setOpened(false)
					}}
				>
					{label}
				</button>
			</Popover.Target>
			<Popover.Dropdown className="tool-receipt-panel" role="dialog">
				<pre className="structured-tool-code">
					<code>{children}</code>
				</pre>
			</Popover.Dropdown>
		</Popover>
	)
}

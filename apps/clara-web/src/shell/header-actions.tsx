import { createContext, useContext, type ReactNode } from "react"

/**
 * Lets the active screen render actions into the shared top bar (right side),
 * so screen-specific controls don't need their own row. The default is a no-op
 * so components work standalone (e.g. in tests) without a provider.
 */
export type SetHeaderActions = (actions: ReactNode) => void

const SetHeaderActionsContext = createContext<SetHeaderActions>(() => undefined)

export const SetHeaderActionsProvider = SetHeaderActionsContext.Provider

export function useSetHeaderActions(): SetHeaderActions {
	return useContext(SetHeaderActionsContext)
}

import { createContext, useContext } from "react"
import type { AuthStatus } from "@clara/shared"
export const AuthContext = createContext<AuthStatus | null>(null)
export const useAuthStatus = () => useContext(AuthContext)

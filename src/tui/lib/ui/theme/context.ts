import { createContext } from 'react'
import type { ThemeTokens } from '@tui/lib/ui/styles'
import { themes } from '@tui/lib/ui/styles'

export const ThemeContext = createContext<ThemeTokens>(themes.light)

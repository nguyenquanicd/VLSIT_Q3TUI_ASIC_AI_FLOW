import type { colors } from './colors'
export type ThemeName = keyof typeof colors
export type ThemeTokens = (typeof colors)[ThemeName]

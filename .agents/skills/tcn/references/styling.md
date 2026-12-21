# Visual decisions

Read `useTheme()` during render. Use `<text fg={theme.mutedForeground}>` for secondary text. Prefer an existing variant or a supported instance prop before changing shared defaults. Change shared geometry in the configured library's `styles.ts`; keep semantic light and dark palettes in `theme/colors.ts`.

For an explicit palette change, preview `tcn theme apply --preset b27GcrRo --dry-run`. This is the default shadcn code. Check `tcn diff` and preserve manual palette edits. Do not parse CSS or OKLCH at runtime. Tweak exports are review data, not implicit runtime styles. Inspect light, dark and constrained widths.

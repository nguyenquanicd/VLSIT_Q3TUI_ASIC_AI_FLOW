# Resolve paths before editing

For v2, `root` defaults to `src`, `alias` to `@`. Join `paths.ui`, `paths.lib` and `router.appDir` to `root`, but resolve `router.entry` and `build.outDir` from the project directory. For `root: "src/tui"`, `alias: "@tui"` and default UI paths, use `src/tui/components/ui/button.tsx` and `@tui/components/ui/button`. Host `@/api/users` may refer to different source.

Inspect `router.enabled` and actual scripts rather than inferring mode from directory names. For v1 read `paths` and `aliases` directly. Preview `tcn migrate --dry-run`; changing configuration does not relocate installed source. Preserve the manifest and any host exclusions. Never generate an alias that shadows the host.

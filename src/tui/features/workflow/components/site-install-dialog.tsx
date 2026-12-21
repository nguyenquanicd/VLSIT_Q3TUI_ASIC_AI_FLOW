import { useTerminalDimensions } from '@opentui/react'
import { useMemo, useState } from 'react'
import { Button } from '@tui/components/ui/button'
import { Dialog, DialogContent, DialogTitle } from '@tui/components/ui/dialog'
import { Input } from '@tui/components/ui/input'
import { useOverlayFocus } from '@tui/hooks/use-focus-info'
import { useTheme } from '@tui/lib/ui/theme/use-theme'
import type { Site, SiteChange, SiteScope } from '../../../../api/workflow'
import { workflowFocus } from '../lib/focus-info'
export function SiteInstallDialog({
  scope,
  site,
  close,
  save,
}: {
  scope: SiteScope
  site?: Site
  close: () => void
  save: (change: SiteChange) => Promise<void>
}) {
  const { width } = useTerminalDimensions()
  const theme = useTheme()
  const [source, setSource] = useState(site?.source ?? '')
  const [name, setName] = useState<string>()
  const id =
    site?.id ??
    name ??
    source
      .trim()
      .replace(/\/+$/, '')
      .split('/')
      .pop()
      ?.replace(/\.git$/, '') ??
    ''
  const [version, setVersion] = useState(site?.version ?? 'HEAD')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const action = site ? 'Update' : 'Install'
  useOverlayFocus(
    useMemo(() => workflowFocus.sites(`${action} site`), [action]),
  )
  async function submit() {
    setBusy(true)
    try {
      await save(
        site
          ? {
              action: 'update',
              scope,
              id,
              version: version.trim(),
              commit: site.commit,
            }
          : {
              action: 'install',
              scope,
              id: id.trim(),
              version: version.trim(),
              source: source.trim(),
            },
      )
      close()
    } catch (e) {
      setError(String(e))
      setBusy(false)
    }
  }
  return (
    <Dialog
      open
      onOpenChange={(v) => {
        if (!v && !busy) close()
      }}
    >
      <DialogContent width={Math.min(64, width - 2)} paddingY={1} gap={1}>
        <DialogTitle>{`${action} site (${scope})`}</DialogTitle>
        {site ? (
          <>
            <text>{`${site.id} @ ${site.commit.slice(0, 12)}`}</text>
            <text truncate>{source}</text>
          </>
        ) : (
          <>
            <Input
              autoFocus
              label="Git source"
              placeholder="Git URL or absolute repository path"
              value={source}
              onValueChange={setSource}
              disabled={busy}
            />
            <Input
              label="Site ID"
              placeholder="Site ID"
              value={id}
              onValueChange={setName}
              disabled={busy}
            />
          </>
        )}
        <box>
          <text>Branch, tag or commit</text>
          <Input
            label="Version"
            autoFocus={!!site}
            value={version}
            onValueChange={setVersion}
            disabled={busy}
          />
        </box>
        {error && <text fg={theme.destructive}>{error}</text>}
        <box flexDirection="row" justifyContent="flex-end" gap={1}>
          <Button variant="ghost" disabled={busy} onPress={close}>
            Cancel
          </Button>
          <Button
            disabled={busy || !id.trim() || !source.trim() || !version.trim()}
            onPress={() => void submit()}
          >
            {busy ? 'Working...' : action}
          </Button>
        </box>
      </DialogContent>
    </Dialog>
  )
}

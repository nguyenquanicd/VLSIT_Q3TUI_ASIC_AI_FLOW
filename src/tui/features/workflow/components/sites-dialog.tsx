import { useTerminalDimensions } from '@opentui/react'
import { useMemo, useState } from 'react'
import { Button } from '@tui/components/ui/button'
import { Dialog, DialogContent, DialogTitle } from '@tui/components/ui/dialog'
import { ScrollArea } from '@tui/components/ui/scroll-area'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
} from '@tui/components/ui/select'
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@tui/components/ui/table'
import { useOverlayFocus } from '@tui/hooks/use-focus-info'
import { cod } from '@tui/lib/ui/nerd-fonts/sets/cod'
import { useTheme } from '@tui/lib/ui/theme/use-theme'
import type { Site, SiteChange, SiteScope } from '../../../../api/workflow'
import type { useDefinitions } from '../hooks/use-definitions'
import { workflowFocus } from '../lib/focus-info'
import { SiteInstallDialog } from './site-install-dialog'
export function SitesDialog({
  browser,
  close,
}: {
  browser: Pick<
    ReturnType<typeof useDefinitions>,
    'sites' | 'loading' | 'observer' | 'siteError' | 'changeSites'
  >
  close: () => void
}) {
  const { width, height } = useTerminalDimensions()
  const theme = useTheme()
  const [scope, setScope] = useState<SiteScope>('project')
  const [id, select] = useState('')
  const [form, setForm] = useState<Site | 'install'>()
  const [remove, setRemove] = useState<Site>()
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const rows = browser.sites.filter((s) => s.scope === scope)
  const missing = rows.filter((s) => s.status === 'missing')
  const current = rows.find((s) => s.id === id) ?? rows[0]
  const locked = browser.observer || busy || browser.loading
  const title = remove ? 'Uninstall site' : 'Sites'
  useOverlayFocus(useMemo(() => workflowFocus.sites(title), [title]))
  async function run(changes: SiteChange[]) {
    setBusy(true)
    setError('')
    try {
      await browser.changeSites(changes)
    } catch (e) {
      setError(String(e))
    } finally {
      setBusy(false)
    }
  }
  function restore(list: Site[]) {
    void run(
      list.map(({ id, commit }) => ({ action: 'restore', scope, id, commit })),
    )
  }
  if (form)
    return (
      <SiteInstallDialog
        site={form === 'install' ? undefined : form}
        scope={scope}
        close={() => setForm(undefined)}
        save={async (change) => {
          await browser.changeSites([change])
          select(change.id)
        }}
      />
    )
  if (remove)
    return (
      <Dialog
        key="remove"
        open
        onOpenChange={(v) => {
          if (!v) setRemove(undefined)
        }}
      >
        <DialogContent width={Math.min(width - 2, 52)} paddingY={1} gap={1}>
          <DialogTitle>Uninstall site</DialogTitle>
          <text>{`Remove ${remove.id} and its links from ${scope}?`}</text>
          <box flexDirection="row" justifyContent="flex-end" gap={1}>
            <Button
              variant="ghost"
              autoFocus
              onPress={() => setRemove(undefined)}
            >
              Cancel
            </Button>
            <Button
              variant="destructive"
              onPress={() => {
                setRemove(undefined)
                void run([
                  {
                    action: 'uninstall',
                    scope,
                    id: remove.id,
                    commit: remove.commit,
                  },
                ])
              }}
            >
              Uninstall
            </Button>
          </box>
        </DialogContent>
      </Dialog>
    )
  return (
    <Dialog
      key="sites"
      open
      onOpenChange={(v) => {
        if (!v && !busy) close()
      }}
    >
      <DialogContent width={Math.min(width - 2, 76)} paddingY={1} gap={1}>
        <DialogTitle>Sites</DialogTitle>
        <box flexDirection="row" gap={1}>
          <Select
            value={scope}
            onValueChange={(v) => {
              setScope(v === 'user' ? 'user' : 'project')
              select('')
              setError('')
            }}
          >
            <SelectTrigger label="Site scope">
              {(scope === 'project' ? 'Project ' : 'User ') + cod.chevron_down}
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="project">Project</SelectItem>
              <SelectItem value="user">User</SelectItem>
            </SelectContent>
          </Select>
          <box flexGrow={1} />
          {!!missing.length && (
            <Button
              variant="ghost"
              disabled={locked}
              onPress={() => restore(missing)}
            >
              Restore All
            </Button>
          )}
          <Button
            icon={cod.add}
            disabled={locked}
            onPress={() => {
              setError('')
              setForm('install')
            }}
          >
            Install
          </Button>
        </box>
        {rows.length ? (
          <>
            <ScrollArea
              label="Sites"
              height={Math.min(2 + rows.length * 2, Math.max(3, height - 16))}
            >
              <box paddingX={1}>
                <Table>
                  <TableHeader>
                    <TableRow>
                      <TableHead>Name</TableHead>
                      <TableHead>Version</TableHead>
                      <TableHead>Status</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {rows.map((site) => (
                      <TableRow
                        key={site.id}
                        selected={site === current}
                        label={site.id}
                        onSelect={() => select(site.id)}
                      >
                        <TableCell>{site.id}</TableCell>
                        <TableCell>
                          {`${site.version} @ ${site.commit.slice(0, 8)}`}
                        </TableCell>
                        <TableCell>{site.status}</TableCell>
                      </TableRow>
                    ))}
                  </TableBody>
                </Table>
              </box>
            </ScrollArea>
            {current && (
              <box>
                <text truncate>{`${current.id} - ${current.source}`}</text>
                {current.reason && <text>{current.reason}</text>}
              </box>
            )}
          </>
        ) : (
          <text>No sites in this scope.</text>
        )}
        {(error || browser.siteError) && (
          <text fg={theme.destructive}>{error || browser.siteError}</text>
        )}
        <box flexDirection="row" gap={1} justifyContent="flex-end">
          {current && (
            <>
              <Button
                variant="ghost"
                disabled={locked}
                onPress={() => setRemove(current)}
              >
                Uninstall
              </Button>
              <Button
                variant="ghost"
                disabled={locked || current.status !== 'installed'}
                onPress={() => {
                  setError('')
                  setForm(current)
                }}
              >
                Update
              </Button>
              {current.status === 'missing' && (
                <Button disabled={locked} onPress={() => restore([current])}>
                  Restore
                </Button>
              )}
            </>
          )}
          <Button variant="ghost" disabled={busy} onPress={close}>
            Close
          </Button>
        </box>
      </DialogContent>
    </Dialog>
  )
}

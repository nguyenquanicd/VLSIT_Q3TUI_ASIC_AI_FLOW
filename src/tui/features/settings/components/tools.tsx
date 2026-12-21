import { useState } from 'react'
import { Button } from '@tui/components/ui/button'
import {
  Dialog,
  DialogContent,
  DialogFooter,
  DialogTitle,
} from '@tui/components/ui/dialog'
import { Input } from '@tui/components/ui/input'
import {
  Table,
  TableBody,
  TableHead,
  TableHeader,
  TableRow,
} from '@tui/components/ui/table'
import { useOverlayFocus } from '@tui/hooks/use-focus-info'
import { cod } from '@tui/lib/ui/nerd-fonts/sets/cod'
import type { Settings } from '../hooks/use-settings'
import { deleteToolFocus } from '../lib/focus-info'
import { key, layers } from '../utils/fields'
import { SettingField } from './setting-field'
export function Tools({ state: s }: { state: Settings }) {
  const { tool: id, selectTool: select } = s
  const [name, setName] = useState('')
  const [variable, setVariable] = useState('')
  const { width } = s.terminal
  const [advanced, setAdvanced] = useState(
    () =>
      s.focusPath === key(['tools', id, 'setup_script']) ||
      s.focusPath === key(['tools', id, 'parse']),
  )
  const [deleting, setDeleting] = useState(false)
  useOverlayFocus(deleting ? deleteToolFocus : null)
  const tools = s.tools(s.layer)
  const fields =
    s.view?.fields.filter((f) => f.path[0] === 'tools' && f.path[1] === id) ??
    []
  const drafts = s.drafts.filter(
    (d) => d.path[0] === 'tools' && d.path[1] === id,
  )
  const local = fields.some((f) => f.value !== undefined)
  const canDelete =
    drafts.some((d) => d.value !== undefined) ||
    fields.some((f) => f.value !== undefined && !s.find(f.path))
  const env = [
    ...new Set(
      [...fields, ...drafts].flatMap(({ path }) =>
        path[0] === 'tools' && path[2] === 'env' ? [path[3]] : [],
      ),
    ),
  ]
  const advancedError = !!(
    s.errors(['tools', id, 'setup_script']) || s.errors(['tools', id, 'parse'])
  )
  const showAdvanced = advanced || advancedError
  return (
    <>
      {!id && (
        <box flexDirection="row" gap={1} alignItems="center">
          <box flexGrow={1} flexBasis={0}>
            <Input
              disabled={s.disabled}
              value={name}
              onValueChange={setName}
              placeholder="Tool ID"
            />
          </box>
          <Button
            icon={cod.add}
            disabled={s.disabled || !name.trim() || tools.includes(name.trim())}
            onPress={() => {
              select(name.trim())
              s.edit(['tools', name.trim(), 'cmd'], '')
              setName('')
            }}
          >
            Add tool
          </Button>
        </box>
      )}
      {id && (
        <>
          <SettingField state={s} path={['tools', id, 'cmd']} label="Command" />
          <SettingField
            state={s}
            path={['tools', id, 'cwd']}
            label="Working directory"
          />
          <SettingField
            state={s}
            path={['tools', id, 'ok_returncodes']}
            label="Success codes (comma-separated)"
          />
          <box flexDirection="row">
            <Button
              variant="ghost"
              icon={showAdvanced ? cod.chevron_down : cod.chevron_right}
              disabled={advancedError}
              onPress={() => setAdvanced(!advanced)}
            >
              Advanced
            </Button>
          </box>
          {showAdvanced && (
            <>
              <SettingField
                state={s}
                path={['tools', id, 'setup_script']}
                label="Setup script"
              />
              <SettingField
                state={s}
                path={['tools', id, 'parse']}
                label="Parser"
              />
            </>
          )}
          <box>
            <text>
              <strong>Environment</strong>
            </text>
            {env.length > 0 && (
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>Variable</TableHead>
                    <TableHead>Value</TableHead>
                    <TableHead width={6}>{''}</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {env.map((v) => (
                    <SettingField
                      key={v}
                      state={s}
                      path={['tools', id, 'env', v]}
                      label={v}
                    />
                  ))}
                </TableBody>
              </Table>
            )}
          </box>
          {!s.observer && (
            <box flexDirection="row" gap={1} alignItems="center">
              <box flexGrow={1} flexBasis={0}>
                <Input
                  disabled={s.disabled}
                  value={variable}
                  onValueChange={setVariable}
                  placeholder="Variable name"
                />
              </box>
              <Button
                icon={cod.add}
                disabled={
                  s.disabled ||
                  !variable.trim() ||
                  env.includes(variable.trim())
                }
                onPress={() => {
                  s.edit(['tools', id, 'env', variable.trim()], '')
                  setVariable('')
                }}
              >
                Add
              </Button>
            </box>
          )}
          {canDelete && !s.observer && (
            <box flexDirection="row" justifyContent="flex-end">
              <Button
                disabled={s.disabled}
                variant="ghost"
                onPress={() => setDeleting(true)}
              >
                Delete
              </Button>
            </box>
          )}
          {deleting && (
            <Dialog open onOpenChange={setDeleting}>
              <DialogContent
                width={Math.max(1, Math.min(width - 2, 56))}
                paddingY={1}
                gap={1}
              >
                <DialogTitle>Delete tool</DialogTitle>
                <text>{`Delete "${id}" from ${layers[s.layer]}?`}</text>
                <text>
                  {local
                    ? 'Apply removes settings for this layer. Any inherited values will take effect.'
                    : 'This discards unsaved edits for this tool only.'}
                </text>
                <DialogFooter>
                  <Button
                    autoFocus
                    variant="ghost"
                    onPress={() => setDeleting(false)}
                  >
                    Cancel
                  </Button>
                  <Button
                    disabled={s.disabled}
                    variant="destructive"
                    onPress={() => {
                      setDeleting(false)
                      s.removeTool(id)
                    }}
                  >
                    Delete
                  </Button>
                </DialogFooter>
              </DialogContent>
            </Dialog>
          )}
        </>
      )}
    </>
  )
}

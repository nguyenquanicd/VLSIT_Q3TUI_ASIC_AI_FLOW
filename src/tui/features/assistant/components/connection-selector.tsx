import {
  Command,
  CommandEmpty,
  CommandInput,
  CommandItem,
  CommandList,
} from '@tui/components/ui/command'
import { providers } from '@tui/features/settings/utils/fields'
import { cod } from '@tui/lib/ui/nerd-fonts/sets/cod'
import type { ConnectionInfo } from '../../../../api/settings'

export function ConnectionSelector({
  connections,
  current,
  empty,
  rows,
  disabled,
  select,
}: {
  connections: ConnectionInfo[]
  current?: string
  empty: string
  rows: number
  disabled: boolean
  select: (connection: ConnectionInfo) => void
}) {
  return (
    <Command defaultValue={current}>
      <CommandInput placeholder="Search connections" />
      <CommandList height={rows}>
        <CommandEmpty>{empty}</CommandEmpty>
        {connections.map((connection) => (
          <CommandItem
            key={connection.id}
            value={connection.id}
            disabled={disabled}
            keywords={[providers[connection.provider]]}
            onSelect={() => select(connection)}
          >{`${current === connection.id ? cod.check : ' '} ${connection.id} - ${providers[connection.provider]}`}</CommandItem>
        ))}
      </CommandList>
    </Command>
  )
}

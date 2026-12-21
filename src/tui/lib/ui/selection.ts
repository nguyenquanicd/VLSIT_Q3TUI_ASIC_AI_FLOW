import { useControllable } from './use-controllable'
export type SelectionProps =
  | {
      type: 'single'
      value?: string
      defaultValue?: string
      onValueChange?: (value: string) => void
    }
  | {
      type: 'multiple'
      value?: string[]
      defaultValue?: string[]
      onValueChange?: (value: string[]) => void
    }

export function useSelection(props: SelectionProps, allowEmpty: boolean) {
  const [value, setValue] = useControllable<string | string[]>(
    props.value,
    props.defaultValue ?? (props.type === 'multiple' ? [] : ''),
    (next) => {
      if (props.type === 'single' && typeof next === 'string')
        props.onValueChange?.(next)
      if (props.type === 'multiple' && Array.isArray(next))
        props.onValueChange?.(next)
    },
  )
  function toggle(item: string) {
    setValue((current) => {
      if (Array.isArray(current))
        return current.includes(item)
          ? current.filter((v) => v !== item)
          : [...current, item]
      return item === current && allowEmpty ? '' : item
    })
  }
  return { selected: Array.isArray(value) ? value : [value], toggle }
}

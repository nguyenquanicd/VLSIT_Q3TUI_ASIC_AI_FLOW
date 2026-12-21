import { Fragment } from 'react'
import {
  Breadcrumb,
  BreadcrumbEllipsis,
  BreadcrumbItem,
  BreadcrumbList,
  BreadcrumbPage,
  BreadcrumbSeparator,
} from '@tui/components/ui/breadcrumb'

export function FocusBreadcrumb({ items }: { items: readonly string[] }) {
  return (
    <box
      height={1}
      flexShrink={0}
      width={Bun.stringWidth(items.join(' › '))}
      overflow="hidden"
    >
      <Breadcrumb>
        <BreadcrumbList>
          {items.map((item, index) => (
            <Fragment key={items.slice(0, index + 1).join('/')}>
              {index > 0 && <BreadcrumbSeparator />}
              <BreadcrumbItem>
                {item === '…' ? (
                  <BreadcrumbEllipsis />
                ) : (
                  <BreadcrumbPage>{item}</BreadcrumbPage>
                )}
              </BreadcrumbItem>
            </Fragment>
          ))}
        </BreadcrumbList>
      </Breadcrumb>
    </box>
  )
}

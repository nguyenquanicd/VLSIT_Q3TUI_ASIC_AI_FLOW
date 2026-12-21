import { testRender } from '@opentui/react/test-utils'
import { act } from 'react'
export async function renderTui(...args: Parameters<typeof testRender>) {
  let ui!: Awaited<ReturnType<typeof testRender>>
  await act(async () => {
    ui = await testRender(...args)
  })
  await act(async () => {
    await ui.renderOnce()
  })
  return ui
}

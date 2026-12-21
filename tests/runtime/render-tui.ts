import { testRender } from '@opentui/react/test-utils'
import { act } from 'react'
export async function renderTui(...args: Parameters<typeof testRender>) {
  let ui!: Awaited<ReturnType<typeof testRender>>
  await act(async () => {
    ui = await testRender(...args)
  })
  let frame: string | undefined
  function captureCharFrame() {
    try {
      frame = ui.captureCharFrame()
      return frame
    } catch (error) {
      if (
        frame === undefined ||
        !(error instanceof Error) ||
        !error.message.includes('OutputBusy')
      )
        throw error
      return frame
    }
  }
  async function renderOnce() {
    await ui.renderOnce()
    if (ui.renderer.isDestroyed) return
    // A native paint can briefly hold the output lease after renderOnce.
    for (let attempt = 0; attempt < 20; attempt++) {
      try {
        frame = ui.captureCharFrame()
        return
      } catch (error) {
        if (!(error instanceof Error) || !error.message.includes('OutputBusy'))
          throw error
        await Bun.sleep(1)
      }
    }
    frame = ui.captureCharFrame()
  }
  await act(renderOnce)
  return { ...ui, renderOnce, captureCharFrame }
}

import { describe, expect, it, vi } from 'vitest'
import { dialogKeydown } from './ConfirmDialog'

const keydown = (key: string) => ({ key, shiftKey: false, preventDefault: vi.fn(), stopImmediatePropagation: vi.fn() })

describe('a confirmation’s keys', () => {
  it('Escape cancels the dialog and goes no further, so the place card behind it stays open', () => {
    const onCancel = vi.fn()
    const e = keydown('Escape')
    dialogKeydown(e as unknown as KeyboardEvent, null, onCancel)
    expect(onCancel).toHaveBeenCalledOnce()
    expect(e.stopImmediatePropagation).toHaveBeenCalledOnce()
    expect(e.preventDefault).toHaveBeenCalledOnce()
  })
  it('other keys reach the rest of the page', () => {
    const onCancel = vi.fn()
    const e = keydown('Enter')
    dialogKeydown(e as unknown as KeyboardEvent, null, onCancel)
    expect(onCancel).not.toHaveBeenCalled()
    expect(e.stopImmediatePropagation).not.toHaveBeenCalled()
  })
})

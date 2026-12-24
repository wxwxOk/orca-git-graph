import { escapeHtml } from './format.ts'
import { ICONS } from './icons.ts'

export type ContextMenuItem =
  | {
      type?: 'item'
      title: string
      checked?: boolean
      visible?: boolean
      onClick: () => void
    }
  | {
      type: 'divider'
    }

export class ContextMenu {
  private menuElem: HTMLUListElement | null = null
  private sourceElem: HTMLElement | null = null
  private onCloseCb: (() => void) | null = null

  constructor() {
    document.addEventListener('click', () => this.close())
    document.addEventListener('contextmenu', (e) => {
      if (this.menuElem && !this.menuElem.contains(e.target as Node)) {
        this.close()
      }
    })
    window.addEventListener('resize', () => this.close())
    document.addEventListener('gitgraph:closePopovers', () => this.close())
  }

  isOpen(): boolean {
    return this.menuElem !== null
  }

  show(
    items: ContextMenuItem[],
    event: MouseEvent,
    sourceElem: HTMLElement | null = null,
    onClose?: () => void
  ): void {
    event.preventDefault()
    event.stopPropagation()
    this.close()

    // Filter hidden items & clean consecutive/leading/trailing dividers
    const cleaned: ContextMenuItem[] = []
    for (const item of items) {
      if (item.type === 'divider') {
        if (cleaned.length > 0 && cleaned[cleaned.length - 1].type !== 'divider') {
          cleaned.push(item)
        }
      } else if (item.visible !== false) {
        cleaned.push(item)
      }
    }
    while (cleaned.length > 0 && cleaned[cleaned.length - 1].type === 'divider') {
      cleaned.pop()
    }
    if (cleaned.length === 0) return

    const hasChecks = cleaned.some((i) => i.type !== 'divider' && typeof i.checked === 'boolean')
    const ul = document.createElement('ul')
    ul.className = `contextMenu${hasChecks ? ' checked' : ''}`

    for (const item of cleaned) {
      const li = document.createElement('li')
      if (item.type === 'divider') {
        li.className = 'contextMenuDivider'
      } else {
        li.className = 'contextMenuItem'
        li.innerHTML =
          (hasChecks && item.checked ? `<span class="contextMenuItemCheck">${ICONS.check}</span>` : '') +
          escapeHtml(item.title)
        li.addEventListener('click', (e) => {
          e.stopPropagation()
          this.close()
          item.onClick()
        })
      }
      ul.appendChild(li)
    }

    document.body.appendChild(ul)
    this.menuElem = ul
    this.sourceElem = sourceElem
    this.onCloseCb = onClose ?? null
    if (sourceElem) sourceElem.classList.add('contextMenuActive')

    // Position and clamp to viewport
    const rect = ul.getBoundingClientRect()
    const left = Math.max(4, Math.min(event.clientX, window.innerWidth - rect.width - 6))
    const top = Math.max(4, Math.min(event.clientY, window.innerHeight - rect.height - 6))
    ul.style.left = `${left}px`
    ul.style.top = `${top}px`
  }

  close(): void {
    if (this.menuElem) {
      this.menuElem.remove()
      this.menuElem = null
    }
    if (this.sourceElem) {
      this.sourceElem.classList.remove('contextMenuActive')
      this.sourceElem = null
    }
    if (this.onCloseCb) {
      const cb = this.onCloseCb
      this.onCloseCb = null
      cb()
    }
  }
}

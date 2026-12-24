import { escapeHtml } from './format.ts'
import { ICONS } from './icons.ts'

export interface DropdownOption {
  name: string
  value: string
  hint?: string
}

export interface DropdownConfig {
  multiple: boolean
  showFilter: boolean
  allLabel?: string
  onChange: (values: string[]) => void
}

export class Dropdown {
  private readonly root: HTMLElement
  private readonly currentElem: HTMLElement
  private readonly menuElem: HTMLElement
  private readonly filterInput: HTMLInputElement | null
  private readonly optionsContainer: HTMLElement
  private readonly config: DropdownConfig
  private options: DropdownOption[] = []
  private selected: string[] = []
  private isOpen = false

  constructor(root: HTMLElement, config: DropdownConfig) {
    this.root = root
    this.config = config
    this.root.classList.add('dropdown')
    if (config.multiple) this.root.classList.add('multi')

    this.currentElem = document.createElement('div')
    this.currentElem.className = 'dropdownCurrentValue'
    this.root.appendChild(this.currentElem)

    this.menuElem = document.createElement('div')
    this.menuElem.className = 'dropdownMenu'
    this.root.appendChild(this.menuElem)

    if (config.showFilter) {
      const filterWrap = document.createElement('div')
      filterWrap.className = 'dropdownFilter'
      this.filterInput = document.createElement('input')
      this.filterInput.type = 'text'
      this.filterInput.className = 'dropdownFilterInput'
      this.filterInput.placeholder = 'Filter...'
      filterWrap.appendChild(this.filterInput)
      this.menuElem.appendChild(filterWrap)
      this.filterInput.addEventListener('input', () => this.renderOptions())
      this.filterInput.addEventListener('keydown', (e) => {
        if (e.key === 'Escape') {
          e.stopPropagation()
          this.close()
        }
      })
    } else {
      this.filterInput = null
    }

    this.optionsContainer = document.createElement('div')
    this.optionsContainer.className = 'dropdownOptions'
    this.menuElem.appendChild(this.optionsContainer)

    this.currentElem.addEventListener('click', (e) => {
      e.stopPropagation()
      if (this.isOpen) this.close()
      else this.open()
    })

    this.menuElem.addEventListener('click', (e) => e.stopPropagation())
    document.addEventListener('click', () => {
      if (this.isOpen) this.close()
    })
    document.addEventListener('gitgraph:closePopovers', (e) => {
      if ((e as CustomEvent).detail !== this && this.isOpen) this.close()
    })
  }

  setOptions(options: DropdownOption[], selected: string[]): void {
    this.options = options
    this.selected = [...selected]
    this.root.classList.add('loaded')
    this.updateCurrentLabel()
    if (this.isOpen) this.renderOptions()
  }

  getSelected(): string[] {
    return [...this.selected]
  }

  open(): void {
    if (this.isOpen) return
    document.dispatchEvent(new CustomEvent('gitgraph:closePopovers', { detail: this }))
    this.isOpen = true
    this.root.classList.add('dropdownOpen')
    if (this.filterInput) {
      this.filterInput.value = ''
    }
    this.renderOptions()
    if (this.filterInput) {
      requestAnimationFrame(() => this.filterInput?.focus())
    }
  }

  close(): void {
    if (!this.isOpen) return
    this.isOpen = false
    this.root.classList.remove('dropdownOpen')
  }

  private updateCurrentLabel(): void {
    if (this.config.multiple) {
      if (this.selected.length === 0) {
        this.currentElem.textContent = this.config.allLabel ?? 'Show All'
      } else {
        const names = this.selected
          .map((v) => this.options.find((o) => o.value === v)?.name ?? v)
          .join(', ')
        this.currentElem.textContent = names
      }
      this.currentElem.title = this.currentElem.textContent ?? ''
    } else {
      const hit = this.options.find((o) => o.value === this.selected[0])
      this.currentElem.textContent = hit ? hit.name : ''
      this.currentElem.title = hit?.hint ? `${hit.name} (${hit.hint})` : hit?.name ?? ''
    }
  }

  private renderOptions(): void {
    const query = (this.filterInput?.value ?? '').trim().toLowerCase()
    const filtered = query
      ? this.options.filter(
          (o) => o.name.toLowerCase().includes(query) || (o.hint && o.hint.toLowerCase().includes(query))
        )
      : this.options

    this.optionsContainer.innerHTML = ''

    if (this.config.multiple && !query) {
      const allEl = document.createElement('div')
      const isAllSelected = this.selected.length === 0
      allEl.className = `dropdownOption${isAllSelected ? ' selected' : ''}`
      allEl.innerHTML = `${isAllSelected ? `<span class="dropdownOptionMultiSelected">${ICONS.check}</span>` : ''}${escapeHtml(this.config.allLabel ?? 'Show All')}`
      allEl.addEventListener('click', () => {
        this.selected = []
        this.updateCurrentLabel()
        this.renderOptions()
        this.config.onChange([])
        this.close()
      })
      this.optionsContainer.appendChild(allEl)
    }

    if (filtered.length === 0) {
      const empty = document.createElement('div')
      empty.className = 'dropdownNoResults'
      empty.textContent = 'No results found.'
      this.optionsContainer.appendChild(empty)
      return
    }

    for (const opt of filtered) {
      const isSel = this.selected.includes(opt.value)
      const row = document.createElement('div')
      row.className = `dropdownOption${isSel ? ' selected' : ''}`
      row.title = opt.hint ? `${opt.name} — ${opt.hint}` : opt.name
      row.innerHTML =
        (this.config.multiple && isSel ? `<span class="dropdownOptionMultiSelected">${ICONS.check}</span>` : '') +
        escapeHtml(opt.name) +
        (opt.hint ? `<span class="dropdownOptionHint">${escapeHtml(opt.hint)}</span>` : '')

      row.addEventListener('click', () => {
        if (this.config.multiple) {
          if (isSel) {
            this.selected = this.selected.filter((v) => v !== opt.value)
          } else {
            this.selected = [...this.selected, opt.value]
          }
          this.updateCurrentLabel()
          this.renderOptions()
          this.config.onChange([...this.selected])
        } else {
          this.selected = [opt.value]
          this.updateCurrentLabel()
          this.close()
          this.config.onChange([opt.value])
        }
      })
      this.optionsContainer.appendChild(row)
    }

    // Clamp max-height so menu stays within viewport
    const rect = this.menuElem.getBoundingClientRect()
    const maxH = Math.max(120, window.innerHeight - rect.top - 16)
    this.optionsContainer.style.maxHeight = `${Math.min(340, maxH)}px`
  }
}

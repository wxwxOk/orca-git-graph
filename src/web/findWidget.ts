import type { DateFormat, GitCommitNode } from '../shared/protocol.ts'
import { formatDate } from './format.ts'
import { ICONS } from './icons.ts'

export interface FindCallbacks {
  getCommits: () => GitCommitNode[]
  getDateFormat: () => DateFormat
  onFindUpdated: (regex: RegExp | null, currentCommitIndex: number | null, openCdv: boolean) => void
}

export class FindWidget {
  private readonly widget: HTMLElement
  private readonly input: HTMLInputElement
  private readonly caseBtn: HTMLElement
  private readonly regexBtn: HTMLElement
  private readonly posElem: HTMLElement
  private readonly prevBtn: HTMLElement
  private readonly nextBtn: HTMLElement
  private readonly openCdvBtn: HTMLElement
  private readonly closeBtn: HTMLElement
  private readonly cb: FindCallbacks

  private visible = false
  private caseSensitive = false
  private useRegex = false
  private openCdvOnMatch = false
  private matches: number[] = []
  private position = -1
  private currentRegex: RegExp | null = null

  constructor(cb: FindCallbacks) {
    this.cb = cb
    this.widget = document.createElement('div')
    this.widget.className = 'findWidget'
    this.widget.innerHTML =
      `<input id="findInput" type="text" placeholder="Find" disabled/>` +
      `<span id="findCaseSensitive" class="findModifier" title="Match Case">Aa</span>` +
      `<span id="findRegex" class="findModifier" title="Use Regular Expression">.*</span>` +
      `<span id="findPosition"></span>` +
      `<span id="findPrev" title="Previous match (Shift+Enter)">${ICONS.arrowUp}</span>` +
      `<span id="findNext" title="Next match (Enter)">${ICONS.arrowDown}</span>` +
      `<span id="findOpenCdv" title="Open the Commit Details View for the current match">${ICONS.openDetails}</span>` +
      `<span id="findClose" title="Close (Escape)">${ICONS.close}</span>`

    document.body.appendChild(this.widget)

    this.input = this.widget.querySelector('#findInput') as HTMLInputElement
    this.caseBtn = this.widget.querySelector('#findCaseSensitive') as HTMLElement
    this.regexBtn = this.widget.querySelector('#findRegex') as HTMLElement
    this.posElem = this.widget.querySelector('#findPosition') as HTMLElement
    this.prevBtn = this.widget.querySelector('#findPrev') as HTMLElement
    this.nextBtn = this.widget.querySelector('#findNext') as HTMLElement
    this.openCdvBtn = this.widget.querySelector('#findOpenCdv') as HTMLElement
    this.closeBtn = this.widget.querySelector('#findClose') as HTMLElement

    this.input.addEventListener('input', () => this.refresh(true))
    this.input.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault()
        if (e.shiftKey) this.prev()
        else this.next()
      } else if (e.key === 'Escape') {
        e.preventDefault()
        this.close()
      }
    })

    this.caseBtn.addEventListener('click', () => {
      this.caseSensitive = !this.caseSensitive
      this.caseBtn.classList.toggle('active', this.caseSensitive)
      this.refresh(true)
    })

    this.regexBtn.addEventListener('click', () => {
      this.useRegex = !this.useRegex
      this.regexBtn.classList.toggle('active', this.useRegex)
      this.refresh(true)
    })

    this.openCdvBtn.addEventListener('click', () => {
      this.openCdvOnMatch = !this.openCdvOnMatch
      this.openCdvBtn.classList.toggle('active', this.openCdvOnMatch)
      if (this.openCdvOnMatch && this.position >= 0 && this.matches[this.position] !== undefined) {
        this.cb.onFindUpdated(this.currentRegex, this.matches[this.position], true)
      }
    })

    this.prevBtn.addEventListener('click', () => this.prev())
    this.nextBtn.addEventListener('click', () => this.next())
    this.closeBtn.addEventListener('click', () => this.close())
  }

  isOpen(): boolean {
    return this.visible
  }

  getHighlightRegex(): RegExp | null {
    return this.visible ? this.currentRegex : null
  }

  getCurrentMatchIndex(): number | null {
    if (!this.visible || this.position < 0) return null
    return this.matches[this.position] ?? null
  }

  open(): void {
    this.visible = true
    this.input.disabled = false
    this.widget.classList.add('active', 'transition')
    this.refresh(false)
    requestAnimationFrame(() => {
      this.input.focus()
      this.input.select()
    })
  }

  close(): void {
    if (!this.visible) return
    this.visible = false
    this.input.disabled = true
    this.widget.classList.remove('active')
    this.widget.removeAttribute('data-error')
    this.currentRegex = null
    this.matches = []
    this.position = -1
    this.cb.onFindUpdated(null, null, false)
  }

  refresh(resetPosition = false): void {
    if (!this.visible) return
    const query = this.input.value
    this.widget.removeAttribute('data-error')

    if (!query) {
      this.currentRegex = null
      this.matches = []
      this.position = -1
      this.updatePositionText()
      this.cb.onFindUpdated(null, null, false)
      return
    }

    let regex: RegExp
    try {
      const pattern = this.useRegex ? query : query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
      regex = new RegExp(pattern, this.caseSensitive ? '' : 'i')
    } catch (err) {
      this.widget.setAttribute('data-error', err instanceof Error ? err.message : 'Invalid regular expression')
      this.currentRegex = null
      this.matches = []
      this.position = -1
      this.updatePositionText()
      this.cb.onFindUpdated(null, null, false)
      return
    }

    this.currentRegex = regex
    const commits = this.cb.getCommits()
    const dateFormat = this.cb.getDateFormat()
    const prevCommitIdx = this.position >= 0 ? this.matches[this.position] : -1
    const matches: number[] = []

    for (let i = 0; i < commits.length; i++) {
      const c = commits[i]
      const dateStr = formatDate(c.date, dateFormat).value
      const hit =
        regex.test(c.message) ||
        regex.test(c.hash) ||
        regex.test(c.author) ||
        regex.test(dateStr) ||
        c.heads.some((h) => regex.test(h)) ||
        c.remotes.some((r) => regex.test(r.name)) ||
        c.tags.some((t) => regex.test(t.name)) ||
        (c.stash !== null && regex.test(c.stash.selector))
      if (hit) matches.push(i)
    }

    this.matches = matches
    if (matches.length === 0) {
      this.position = -1
    } else if (!resetPosition && prevCommitIdx !== -1 && matches.includes(prevCommitIdx)) {
      this.position = matches.indexOf(prevCommitIdx)
    } else {
      this.position = 0
    }

    this.updatePositionText()
    const activeIdx = this.position >= 0 ? this.matches[this.position] : null
    this.cb.onFindUpdated(this.currentRegex, activeIdx, this.openCdvOnMatch)
  }

  prev(): void {
    if (this.matches.length === 0) return
    this.position = this.position <= 0 ? this.matches.length - 1 : this.position - 1
    this.updatePositionText()
    this.cb.onFindUpdated(this.currentRegex, this.matches[this.position], this.openCdvOnMatch)
  }

  next(): void {
    if (this.matches.length === 0) return
    this.position = (this.position + 1) % this.matches.length
    this.updatePositionText()
    this.cb.onFindUpdated(this.currentRegex, this.matches[this.position], this.openCdvOnMatch)
  }

  private updatePositionText(): void {
    const hasMatches = this.matches.length > 0
    this.prevBtn.classList.toggle('disabled', !hasMatches)
    this.nextBtn.classList.toggle('disabled', !hasMatches)
    if (!this.input.value) {
      this.posElem.textContent = ''
    } else if (!hasMatches) {
      this.posElem.textContent = 'No Results'
    } else {
      this.posElem.textContent = `${this.position + 1} of ${this.matches.length}`
    }
  }
}

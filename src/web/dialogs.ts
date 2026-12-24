import type { SpaceSubstitution } from '../shared/protocol.ts'
import { applySpaceSubstitution, escapeHtml } from './format.ts'
import { ICONS } from './icons.ts'

export type DialogField =
  | {
      type: 'text'
      name: string
      label: string
      default: string
      placeholder?: string
      required?: boolean
      isRef?: boolean
      info?: string
    }
  | {
      type: 'checkbox'
      name: string
      label: string
      default: boolean
      info?: string
    }
  | {
      type: 'select'
      name: string
      label: string
      options: { name: string; value: string }[]
      default: string
      info?: string
    }
  | {
      type: 'multi-checkbox'
      name: string
      label: string
      options: { name: string; value: string; checked?: boolean }[]
      info?: string
    }
  | {
      type: 'radio'
      name: string
      label?: string
      options: { name: string; value: string }[]
      default: string
    }

export type DialogValues = Record<string, string | boolean | string[]>

export class DialogManager {
  private backdrop: HTMLElement | null = null
  private dialogElem: HTMLElement | null = null
  private sourceElem: HTMLElement | null = null
  private onSubmitAction: (() => void) | null = null
  private spaceSubstitution: SpaceSubstitution = 'None'

  setSpaceSubstitution(mode: SpaceSubstitution): void {
    this.spaceSubstitution = mode
  }

  isOpen(): boolean {
    return this.dialogElem !== null
  }

  handleKeyDown(e: KeyboardEvent): boolean {
    if (!this.dialogElem) return false
    if (e.key === 'Escape') {
      e.preventDefault()
      this.close()
      return true
    }
    if (e.key === 'Enter' && this.onSubmitAction) {
      const tag = (e.target as HTMLElement | null)?.tagName
      if (tag !== 'TEXTAREA') {
        e.preventDefault()
        this.onSubmitAction()
        return true
      }
    }
    return false
  }

  close(): void {
    if (this.backdrop) {
      this.backdrop.remove()
      this.backdrop = null
    }
    if (this.dialogElem) {
      this.dialogElem.remove()
      this.dialogElem = null
    }
    if (this.sourceElem) {
      this.sourceElem.classList.remove('dialogActive')
      this.sourceElem = null
    }
    this.onSubmitAction = null
  }

  private mount(html: string, sourceElem?: HTMLElement | null, closableOnBackdrop = true): HTMLElement {
    this.close()
    const backdrop = document.createElement('div')
    backdrop.id = 'eventCaptureElem'
    backdrop.className = 'dialogBackdrop'
    if (closableOnBackdrop) {
      backdrop.addEventListener('click', () => this.close())
    }
    document.body.appendChild(backdrop)

    const dialog = document.createElement('div')
    dialog.className = 'dialog'
    dialog.innerHTML = `<div class="dialogContent">${html}</div>`
    dialog.addEventListener('click', (e) => e.stopPropagation())
    document.body.appendChild(dialog)

    this.backdrop = backdrop
    this.dialogElem = dialog
    this.sourceElem = sourceElem ?? null
    if (this.sourceElem) this.sourceElem.classList.add('dialogActive')
    return dialog
  }

  showActionRunning(message: string): void {
    this.mount(
      `<div class="actionRunning">${ICONS.loading}<span>${escapeHtml(message)}</span></div>`,
      null,
      false
    )
  }

  showError(title: string, message: string, sourceElem?: HTMLElement | null): void {
    const dialog = this.mount(
      `<div class="dialogAlert">${ICONS.alert}<b>${escapeHtml(title)}</b></div>` +
        `<div class="messageContent errorContent">${escapeHtml(message).replace(/\n/g, '<br>')}</div>` +
        `<div class="dialogButtons"><div id="dialogAction" class="roundedBtn">Dismiss</div></div>`,
      sourceElem
    )
    const closeFn = () => this.close()
    dialog.querySelector('#dialogAction')?.addEventListener('click', closeFn)
    this.onSubmitAction = closeFn
  }

  showInfo(title: string, bodyHtml: string, actionLabel?: string, onAction?: () => void): void {
    const extraBtn = actionLabel
      ? `<div id="dialogAction" class="roundedBtn">${escapeHtml(actionLabel)}</div>`
      : ''
    const dialog = this.mount(
      `<div class="dialogTitle"><b>${escapeHtml(title)}</b></div>` +
        `<div class="messageContent">${bodyHtml}</div>` +
        `<div class="dialogButtons">${extraBtn}<div id="dialogCancel" class="roundedBtn">${actionLabel ? 'Close' : 'OK'}</div></div>`
    )
    dialog.querySelector('#dialogCancel')?.addEventListener('click', () => this.close())
    if (actionLabel && onAction) {
      const run = () => {
        this.close()
        onAction()
      }
      dialog.querySelector('#dialogAction')?.addEventListener('click', run)
      this.onSubmitAction = run
    } else {
      this.onSubmitAction = () => this.close()
    }
  }

  showConfirmation(
    messageHtml: string,
    actionLabel: string,
    onConfirm: () => void,
    sourceElem?: HTMLElement | null
  ): void {
    const dialog = this.mount(
      `<div class="dialogMessage">${messageHtml}</div>` +
        `<div class="dialogButtons">` +
        `<div id="dialogAction" class="roundedBtn">${escapeHtml(actionLabel)}</div>` +
        `<div id="dialogCancel" class="roundedBtn">Cancel</div>` +
        `</div>`,
      sourceElem
    )
    const run = () => {
      this.close()
      onConfirm()
    }
    dialog.querySelector('#dialogAction')?.addEventListener('click', run)
    dialog.querySelector('#dialogCancel')?.addEventListener('click', () => this.close())
    this.onSubmitAction = run
  }

  showForm(
    messageHtml: string,
    fields: DialogField[],
    actionLabel: string,
    onSubmit: (values: DialogValues) => void,
    sourceElem?: HTMLElement | null
  ): void {
    const rowsHtml = fields
      .map((field, idx) => {
        const infoHtml = field.info
          ? `<span class="dialogInfo" title="${escapeHtml(field.info)}">${ICONS.info}</span>`
          : ''
        if (field.type === 'text') {
          return `<tr class="largeField"><td>${escapeHtml(field.label)}:</td><td class="inputCol"><input id="df_${idx}" type="text" value="${escapeHtml(field.default)}" placeholder="${escapeHtml(field.placeholder ?? '')}"/>${infoHtml}</td></tr>`
        }
        if (field.type === 'select') {
          const opts = field.options
            .map(
              (o) =>
                `<option value="${escapeHtml(o.value)}"${o.value === field.default ? ' selected' : ''}>${escapeHtml(o.name)}</option>`
            )
            .join('')
          return `<tr class="largeField"><td>${escapeHtml(field.label)}:</td><td class="inputCol"><select id="df_${idx}" class="dialogSelect">${opts}</select>${infoHtml}</td></tr>`
        }
        if (field.type === 'checkbox') {
          return `<tr class="mediumField"><td colspan="2"><span class="dialogFormCheckbox"><label><input id="df_${idx}" type="checkbox"${field.default ? ' checked' : ''}/><span class="customCheckbox"></span>${escapeHtml(field.label)}</label>${infoHtml}</span></td></tr>`
        }
        if (field.type === 'radio') {
          const radios = field.options
            .map(
              (o, ri) =>
                `<div class="dialogFormRadio"><label><input name="df_${idx}" id="df_${idx}_${ri}" type="radio" value="${escapeHtml(o.value)}"${o.value === field.default ? ' checked' : ''}/><span class="customRadio"></span>${escapeHtml(o.name)}</label></div>`
            )
            .join('')
          const lbl = field.label ? `<div class="dialogFieldHeading">${escapeHtml(field.label)}</div>` : ''
          return `<tr><td colspan="2">${lbl}${radios}</td></tr>`
        }
        if (field.type === 'multi-checkbox') {
          const checks = field.options
            .map(
              (o, ci) =>
                `<div class="dialogFormCheckbox multiOpt"><label><input data-group="df_${idx}" id="df_${idx}_${ci}" type="checkbox" value="${escapeHtml(o.value)}"${o.checked ? ' checked' : ''}/><span class="customCheckbox"></span>${escapeHtml(o.name)}</label></div>`
            )
            .join('')
          return `<tr><td colspan="2"><div class="dialogFieldHeading">${escapeHtml(field.label)}${infoHtml}</div><div class="multiCheckList">${checks}</div></td></tr>`
        }
        return ''
      })
      .join('')

    const dialog = this.mount(
      `<div class="dialogMessage">${messageHtml}</div>` +
        `<table class="dialogForm multi">${rowsHtml}</table>` +
        `<div class="dialogButtons">` +
        `<div id="dialogAction" class="roundedBtn">${escapeHtml(actionLabel)}</div>` +
        `<div id="dialogCancel" class="roundedBtn">Cancel</div>` +
        `</div>`,
      sourceElem
    )

    const actionBtn = dialog.querySelector('#dialogAction') as HTMLElement

    const validate = (): boolean => {
      let valid = true
      fields.forEach((field, idx) => {
        if (field.type === 'text' && field.required) {
          const input = dialog.querySelector(`#df_${idx}`) as HTMLInputElement | null
          if (!input || input.value.trim() === '') valid = false
        }
      })
      dialog.classList.toggle('noInput', !valid)
      return valid
    }

    fields.forEach((field, idx) => {
      if (field.type === 'text') {
        const input = dialog.querySelector(`#df_${idx}`) as HTMLInputElement | null
        if (!input) return
        input.addEventListener('input', () => {
          if (field.isRef && this.spaceSubstitution !== 'None') {
            const start = input.selectionStart ?? input.value.length
            const next = applySpaceSubstitution(input.value, this.spaceSubstitution)
            if (next !== input.value) {
              input.value = next
              input.setSelectionRange(start, start)
            }
          }
          validate()
        })
      }
    })

    validate()

    // Focus first text input automatically
    const firstInput = dialog.querySelector('input[type="text"]') as HTMLInputElement | null
    if (firstInput) {
      requestAnimationFrame(() => {
        firstInput.focus()
        firstInput.select()
      })
    }

    const submit = () => {
      if (!validate()) return
      const values: DialogValues = {}
      fields.forEach((field, idx) => {
        if (field.type === 'text') {
          const el = dialog.querySelector(`#df_${idx}`) as HTMLInputElement | null
          values[field.name] = (el?.value ?? '').trim()
        } else if (field.type === 'select') {
          const el = dialog.querySelector(`#df_${idx}`) as HTMLSelectElement | null
          values[field.name] = el?.value ?? field.default
        } else if (field.type === 'checkbox') {
          const el = dialog.querySelector(`#df_${idx}`) as HTMLInputElement | null
          values[field.name] = Boolean(el?.checked)
        } else if (field.type === 'radio') {
          const checked = dialog.querySelector(`input[name="df_${idx}"]:checked`) as HTMLInputElement | null
          values[field.name] = checked?.value ?? field.default
        } else if (field.type === 'multi-checkbox') {
          const boxes = Array.from(dialog.querySelectorAll(`input[data-group="df_${idx}"]:checked`)) as HTMLInputElement[]
          values[field.name] = boxes.map((b) => b.value)
        }
      })
      this.close()
      onSubmit(values)
    }

    actionBtn.addEventListener('click', submit)
    dialog.querySelector('#dialogCancel')?.addEventListener('click', () => this.close())
    this.onSubmitAction = submit
  }
}

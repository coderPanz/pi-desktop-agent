/* global document, window, innerHeight, getComputedStyle, Event, MutationObserver */
/* 可选的无框架控件。保留原字段作为表单和业务事件的数据源。 */
(() => {
  const instances = new WeakMap()
  let opened
  let nextId = 0
  const close = (focus = false) => {
    if (!opened) return
    const current = opened
    opened = undefined
    current.panel.hidden = true
    current.button.setAttribute('aria-expanded', 'false')
    if (focus) current.button.focus()
  }
  const labelFor = element => {
    const explicit = element.getAttribute('aria-label')
    if (explicit) return explicit
    const label = element.labels?.[0]?.cloneNode(true)
    if (!label) return '选择'
    label.querySelectorAll('input, select, textarea, button, .pi-dom-control').forEach(control => control.remove())
    return label.textContent.trim() || '选择'
  }
  const place = (root, panel) => {
    const rect = root.getBoundingClientRect()
    let top = 0, bottom = innerHeight
    for (let parent = root.parentElement; parent; parent = parent.parentElement) {
      if (/(auto|scroll|hidden|clip)/.test(getComputedStyle(parent).overflowY)) {
        const box = parent.getBoundingClientRect()
        top = Math.max(top, box.top); bottom = Math.min(bottom, box.bottom)
      }
    }
    panel.classList.toggle('pi-select-panel--above', bottom - rect.bottom < 260 && rect.top - top > bottom - rect.bottom)
  }
  const createRoot = (element, label) => {
    const root = document.createElement('div')
    root.className = 'pi-select pi-dom-control'
    const button = document.createElement('button')
    button.type = 'button'; button.className = 'pi-select-trigger'; button.setAttribute('aria-label', label)
    button.setAttribute('aria-haspopup', 'listbox'); button.setAttribute('aria-expanded', 'false')
    const text = document.createElement('span'); text.className = 'pi-select-label'
    const arrow = document.createElementNS('http://www.w3.org/2000/svg', 'svg')
    arrow.classList.add('pi-select-icon'); arrow.setAttribute('viewBox', '0 0 24 24'); arrow.setAttribute('aria-hidden', 'true')
    const path = document.createElementNS('http://www.w3.org/2000/svg', 'path')
    path.setAttribute('d', 'm6 9 6 6 6-6'); path.setAttribute('fill', 'none'); path.setAttribute('stroke', 'currentColor'); path.setAttribute('stroke-width', '1.75'); path.setAttribute('stroke-linecap', 'round'); path.setAttribute('stroke-linejoin', 'round')
    arrow.append(path); button.append(text, arrow)
    const panel = document.createElement('div'); panel.className = 'pi-select-panel'; panel.hidden = true
    root.append(button, panel); element.insertAdjacentElement('afterend', root)
    root.addEventListener('click', event => event.stopPropagation())
    return { root, button, text, panel }
  }
  const mountSelect = select => {
    if (instances.has(select)) return instances.get(select)
    const ui = createRoot(select, labelFor(select))
    select.classList.add('pi-native-select'); select.tabIndex = -1; select.setAttribute('aria-hidden', 'true')
    ui.button.setAttribute('role', 'combobox')
    let active = 0
    const list = document.createElement('div'); list.className = 'pi-select-options'; list.setAttribute('role', 'listbox'); list.id = 'pi-dom-options-' + (++nextId)
    ui.button.setAttribute('aria-controls', list.id)
    const search = document.createElement('input'); search.type = 'search'; search.placeholder = '搜索…'; search.setAttribute('aria-label', '搜索' + labelFor(select))
    search.setAttribute('role', 'combobox'); search.setAttribute('aria-autocomplete', 'list'); search.setAttribute('aria-controls', list.id); search.setAttribute('aria-expanded', 'true')
    const searchBox = document.createElement('div'); searchBox.className = 'pi-select-search'; searchBox.append(search)
    ui.panel.append(searchBox, list)
    const options = () => Array.from(select.options).filter(option => !option.hidden && option.textContent.toLocaleLowerCase().includes(search.value.trim().toLocaleLowerCase()))
    const refresh = () => {
      const selected = select.selectedOptions[0]
      ui.text.textContent = selected?.textContent || '请选择'
      ui.button.disabled = select.disabled
      if (select.required) ui.button.setAttribute('aria-required', 'true')
      else ui.button.removeAttribute('aria-required')
      if (select.validity.valid) ui.button.removeAttribute('aria-invalid')
      const values = options(); list.replaceChildren()
      active = Math.min(active, Math.max(0, values.length - 1))
      values.forEach((option, index) => {
        const item = document.createElement('div'); item.className = 'pi-select-option'; item.setAttribute('role', 'option')
        item.id = list.id + '-' + index
        item.setAttribute('aria-selected', String(option.selected)); item.setAttribute('aria-disabled', String(option.disabled))
        item.classList.toggle('is-active', index === active); item.classList.toggle('is-disabled', option.disabled)
        item.textContent = option.textContent
        item.addEventListener('mousemove', () => { if (!option.disabled && active !== index) { active = index; refresh() } })
        item.addEventListener('mousedown', event => event.preventDefault())
        item.addEventListener('click', () => choose(option))
        list.append(item)
      })
      if (!values.length) { const empty = document.createElement('div'); empty.className = 'pi-select-empty'; empty.textContent = '没有匹配的选项'; list.append(empty) }
      if (values.length) { ui.button.setAttribute('aria-activedescendant', list.id + '-' + active); search.setAttribute('aria-activedescendant', list.id + '-' + active) }
      else { ui.button.removeAttribute('aria-activedescendant'); search.removeAttribute('aria-activedescendant') }
      searchBox.hidden = select.options.length < 9
    }
    const choose = option => {
      if (!option || option.disabled) return
      const changed = select.value !== option.value
      select.value = option.value
      close(true); refresh()
      if (changed) { select.dispatchEvent(new Event('input', { bubbles: true })); select.dispatchEvent(new Event('change', { bubbles: true })) }
    }
    const show = () => {
      if (select.disabled) return
      close(); search.value = ''; active = Math.max(0, Array.from(select.options).findIndex(option => option.selected))
      refresh(); place(ui.root, ui.panel); ui.panel.hidden = false; ui.button.setAttribute('aria-expanded', 'true'); opened = ui
      if (!searchBox.hidden) search.focus()
    }
    ui.button.addEventListener('click', () => { if (opened === ui) close(); else show() })
    ui.root.addEventListener('keydown', event => {
      if (event.key === 'Escape' && opened === ui) { event.preventDefault(); event.stopPropagation(); close(true); return }
      if (event.key === 'Tab') { close(); return }
      if (opened !== ui && ['ArrowDown', 'ArrowUp', 'Enter', ' '].includes(event.key)) { event.preventDefault(); show(); return }
      if (opened !== ui) return
      const values = options()
      if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
        event.preventDefault()
        const step = event.key === 'ArrowDown' ? 1 : -1
        for (let n = 0; n < values.length; n++) { active = (active + step + values.length) % values.length; if (!values[active].disabled) break }
        refresh(); list.children[active]?.scrollIntoView({ block: 'nearest' })
      } else if (event.key === 'Enter') { event.preventDefault(); choose(values[active]) }
    })
    search.addEventListener('input', () => { active = 0; refresh() })
    select.addEventListener('change', () => { if (select.validity.valid) ui.button.removeAttribute('aria-invalid'); refresh() })
    select.addEventListener('invalid', event => { event.preventDefault(); ui.button.setAttribute('aria-invalid', 'true'); ui.button.focus() })
    const observer = new MutationObserver(refresh)
    observer.observe(select, { childList: true, subtree: true, attributes: true, characterData: true })
    const instance = { refresh }; instances.set(select, instance); refresh(); return instance
  }
  const mountDate = input => {
    if (instances.has(input)) return instances.get(input)
    input.type = 'text'; input.placeholder = 'YYYY-MM-DD'; input.maxLength = 10; input.autocomplete = 'off'
    input.pattern = '\\d{4}-\\d{2}-\\d{2}'
    const ui = createRoot(input, '选择' + labelFor(input))
    ui.root.prepend(input)
    ui.root.classList.add('pi-date-control'); ui.button.setAttribute('aria-haspopup', 'dialog')
    ui.button.classList.add('pi-date-trigger'); ui.text.textContent = '日期'
    let date = new Date()
    const parse = value => {
      const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value)
      if (!match || Number(match[1]) < 100) return undefined
      const result = new Date(Number(match[1]), Number(match[2]) - 1, Number(match[3]))
      return result.getFullYear() === Number(match[1]) && result.getMonth() === Number(match[2]) - 1 && result.getDate() === Number(match[3]) ? result : undefined
    }
    const format = value => [value.getFullYear(), String(value.getMonth() + 1).padStart(2, '0'), String(value.getDate()).padStart(2, '0')].join('-')
    const validate = () => {
      const valid = input.value === '' || (parse(input.value) && (!input.min || input.value >= input.min) && (!input.max || input.value <= input.max))
      input.setCustomValidity(valid ? '' : '请输入有效范围内的日期，例如 2026-12-09。')
    }
    const render = () => {
      const year = date.getFullYear(), month = date.getMonth(), day = date.getDate()
      ui.panel.replaceChildren(); ui.panel.setAttribute('role', 'dialog'); ui.panel.setAttribute('aria-label', '选择日期')
      const header = document.createElement('div'); header.className = 'pi-calendar-header'
      const previous = document.createElement('button'); previous.type = 'button'; previous.className = 'pi-calendar-nav'; previous.textContent = '‹'; previous.setAttribute('aria-label', '上个月')
      const next = document.createElement('button'); next.type = 'button'; next.className = 'pi-calendar-nav'; next.textContent = '›'; next.setAttribute('aria-label', '下个月')
      const title = document.createElement('span'); title.textContent = year + ' 年 ' + (month + 1) + ' 月'
      const moveMonth = offset => { date = new Date(year, month + offset, Math.min(day, new Date(year, month + offset + 1, 0).getDate())); render() }
      previous.addEventListener('click', () => moveMonth(-1)); next.addEventListener('click', () => moveMonth(1))
      header.append(previous, title, next); ui.panel.append(header)
      const grid = document.createElement('div'); grid.className = 'pi-calendar-grid'; grid.setAttribute('role', 'grid'); grid.setAttribute('aria-label', title.textContent)
      for (const week of ['日', '一', '二', '三', '四', '五', '六']) { const item = document.createElement('span'); item.className = 'pi-calendar-week'; item.textContent = week; grid.append(item) }
      for (let i = 0; i < new Date(year, month, 1).getDay(); i++) grid.append(document.createElement('span'))
      const days = new Date(year, month + 1, 0).getDate()
      for (let n = 1; n <= days; n++) {
        const current = new Date(year, month, n), value = format(current)
        const button = document.createElement('button'); button.type = 'button'; button.textContent = String(n); button.setAttribute('aria-label', value)
        button.className = 'pi-calendar-day'; button.classList.toggle('is-selected', value === input.value)
        button.disabled = Boolean((input.min && value < input.min) || (input.max && value > input.max))
        button.addEventListener('click', () => { input.value = value; validate(); input.dispatchEvent(new Event('input', { bubbles: true })); input.dispatchEvent(new Event('change', { bubbles: true })); close(true) })
        button.addEventListener('keydown', event => {
          const delta = { ArrowLeft: -1, ArrowRight: 1, ArrowUp: -7, ArrowDown: 7 }[event.key]
          if (delta === undefined) return
          event.preventDefault(); date = new Date(year, month, n + delta); render(); ui.panel.querySelector('[aria-label="' + format(date) + '"]')?.focus()
        })
        grid.append(button)
      }
      ui.panel.append(grid)
      const clear = document.createElement('button'); clear.type = 'button'; clear.className = 'pi-calendar-clear'; clear.textContent = '清除日期'
      clear.addEventListener('click', () => { input.value = ''; validate(); input.dispatchEvent(new Event('input', { bubbles: true })); input.dispatchEvent(new Event('change', { bubbles: true })); close(true) })
      ui.panel.append(clear)
    }
    const refresh = () => { ui.button.disabled = input.disabled; validate() }
    ui.button.addEventListener('click', () => { if (opened === ui) { close(); return }; close(); date = parse(input.value) || new Date(); render(); place(ui.root, ui.panel); ui.panel.hidden = false; ui.button.setAttribute('aria-expanded', 'true'); opened = ui })
    ui.root.addEventListener('keydown', event => { if (event.key === 'Escape' && opened === ui) { event.preventDefault(); event.stopPropagation(); close(true) } else if (event.key === 'Tab' && opened === ui) close() })
    input.addEventListener('input', validate); input.addEventListener('change', validate)
    const instance = { refresh }; instances.set(input, instance); refresh(); return instance
  }
  document.addEventListener('pointerdown', event => { if (opened && !opened.root.contains(event.target)) close() }, true)
  document.addEventListener('scroll', event => { if (opened && !opened.root.contains(event.target)) close() }, true)
  window.addEventListener('resize', () => close())
  let dialogOpen = false
  const dialog = ({ title, message = '', value, maxLength, confirmLabel = '确定', cancelLabel = '取消' }) => {
    if (dialogOpen) return Promise.reject(new Error('已有弹窗打开'))
    dialogOpen = true
    close()
    const previous = document.activeElement
    const backdrop = document.createElement('div'); backdrop.className = 'pi-dialog-backdrop'
    const box = document.createElement('div'); box.className = 'pi-dialog'; box.setAttribute('role', 'dialog'); box.setAttribute('aria-modal', 'true')
    const heading = document.createElement('h2'); heading.className = 'pi-dialog-title'; heading.id = 'pi-dialog-title-' + (++nextId); heading.textContent = title
    box.setAttribute('aria-labelledby', heading.id); box.append(heading)
    if (message) {
      const description = document.createElement('p'); description.className = 'pi-dialog-message'; description.id = 'pi-dialog-message-' + nextId; description.textContent = message
      box.setAttribute('aria-describedby', description.id); box.append(description)
    }
    const form = document.createElement('form'); form.className = 'pi-dialog-form'
    let input
    if (value !== undefined) {
      input = document.createElement('input'); input.className = 'pi-field'; input.type = 'text'; input.value = String(value); input.setAttribute('aria-label', title)
      if (Number.isInteger(maxLength) && maxLength > 0) input.maxLength = maxLength
      form.append(input)
    }
    const actions = document.createElement('div'); actions.className = 'pi-dialog-actions'
    const cancel = document.createElement('button'); cancel.className = 'pi-dialog-cancel'; cancel.type = 'button'; cancel.textContent = cancelLabel
    const confirm = document.createElement('button'); confirm.className = 'pi-dialog-confirm'; confirm.type = 'submit'; confirm.textContent = confirmLabel
    actions.append(cancel, confirm); form.append(actions); box.append(form); backdrop.append(box); document.body.append(backdrop)
    return new Promise(resolve => {
      const finish = result => {
        backdrop.remove(); dialogOpen = false
        if (previous && previous.isConnected && typeof previous.focus === 'function') previous.focus()
        resolve(result)
      }
      cancel.addEventListener('click', () => finish(null))
      form.addEventListener('submit', event => { event.preventDefault(); finish(input ? input.value : true) })
      backdrop.addEventListener('pointerdown', event => { if (event.target === backdrop) finish(null) })
      backdrop.addEventListener('keydown', event => {
        if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); finish(null); return }
        if (event.key !== 'Tab') return
        const focusable = [input, cancel, confirm].filter(Boolean)
        const index = focusable.indexOf(document.activeElement)
        if (index < 0 || (event.shiftKey && index === 0) || (!event.shiftKey && index === focusable.length - 1)) {
          event.preventDefault(); focusable[event.shiftKey ? focusable.length - 1 : 0].focus()
        }
      })
      ;(input || cancel).focus()
    })
  }
  window.PiControls = {
    mount(root = document) { root.querySelectorAll('select[data-pi-select]').forEach(mountSelect); root.querySelectorAll('input[data-pi-date]').forEach(mountDate) },
    refresh(root = document) { root.querySelectorAll('select[data-pi-select]').forEach(element => mountSelect(element).refresh()); root.querySelectorAll('input[data-pi-date]').forEach(element => mountDate(element).refresh()) },
    dialog,
  }
})()

// Turns the four steps at the top into tabs. Without this file they are shown one after the other.
const session = document.getElementById('session')
const list = session.querySelector('.tabs'), tabs = [...list.children], panes = [...session.querySelectorAll('.pane')]
session.classList.add('on')
list.setAttribute('role', 'tablist')
const show = (n, focus) => tabs.forEach((tab, i) => {
  tab.setAttribute('aria-selected', i === n)
  tab.tabIndex = i === n ? 0 : -1
  panes[i].hidden = i !== n
  if (focus && i === n) tab.focus()
})
tabs.forEach((tab, i) => {
  const pane = panes[i]
  tab.id = `tab-${pane.id}`
  tab.setAttribute('role', 'tab'); tab.setAttribute('aria-controls', pane.id)
  pane.setAttribute('role', 'tabpanel'); pane.setAttribute('aria-labelledby', tab.id)
  tab.addEventListener('click', (e) => { e.preventDefault(); show(i) })
  tab.addEventListener('keydown', (e) => {
    const step = { ArrowRight: 1, ArrowDown: 1, ArrowLeft: -1, ArrowUp: -1 }[e.key]
    if (step) { e.preventDefault(); show((i + step + tabs.length) % tabs.length, true) }
    if (e.key === ' ') { e.preventDefault(); show(i) }
  })
})
show(Math.max(0, panes.findIndex((p) => `#${p.id}` === location.hash)))

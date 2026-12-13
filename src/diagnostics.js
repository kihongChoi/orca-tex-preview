export function renderBuildDiagnostics(container, diagnostics, onSelect) {
  const items = diagnostics.map(({ level, message, location }) => {
    const item = document.createElement(location ? 'button' : 'div')
    item.className = 'diag-item ' + level
    item.textContent = message
    if (location) {
      item.type = 'button'
      item.title = 'Open source: ' + location.filePath + ':' + location.line
      item.addEventListener('click', async () => {
        item.disabled = true
        try {
          await onSelect(location)
        } finally {
          item.disabled = false
        }
      })
    }
    return item
  })
  container.replaceChildren(...items)
  container.hidden = !items.length
}

export async function openDiagnosticSource(location, showFailure) {
  try {
    const { opened } = await window.orca.plugin.request('tex.openDiagnosticSource', location)
    if (opened) return
  } catch {
    // The file may have moved or the workspace may have closed since the build.
  }
  showFailure('Could not open diagnostic source')
}

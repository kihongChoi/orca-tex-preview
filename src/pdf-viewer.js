import * as pdfjsLib from '../vendor/pdfjs/pdf.min.mjs'

pdfjsLib.GlobalWorkerOptions.workerSrc = new URL(
  '../vendor/pdfjs/pdf.worker.min.mjs',
  import.meta.url
).href

const CHUNK_SIZE = 512 * 1024

function decodeBase64ToBytes(b64) {
  const binary = atob(b64)
  const len = binary.length
  const bytes = new Uint8Array(len)
  for (let i = 0; i < len; i++) {
    bytes[i] = binary.charCodeAt(i)
  }
  return bytes
}

export async function fetchPdfBytes(pdfPath) {
  const first = await window.orca.plugin.request('tex.readPdfChunk', {
    pdfPath,
    offset: 0,
    length: CHUNK_SIZE
  })
  const total = first.totalBytes
  const out = new Uint8Array(total)
  const firstBytes = decodeBase64ToBytes(first.chunkBase64)
  out.set(firstBytes, 0)

  let offset = firstBytes.length
  while (offset < total) {
    const res = await window.orca.plugin.request('tex.readPdfChunk', {
      pdfPath,
      offset,
      length: CHUNK_SIZE
    })
    const chunk = decodeBase64ToBytes(res.chunkBase64)
    if (chunk.length === 0) break
    out.set(chunk, offset)
    offset += chunk.length
  }
  return out
}

export class PdfJsViewer {
  constructor(container, options = {}) {
    this.container = container
    this.onPageChange = options.onPageChange || (() => {})
    this.onInverseSync = options.onInverseSync || (() => {})

    this.pdfInfo = null
    this.pdfDoc = null
    this.zoomMode = 'fit' // 'fit' | 'manual'
    this.zoomScale = 1.0
    this.viewMode = 'single' // 'single' | 'two-up'
    this.observer = null
    this.renderTasks = new Map() // pageNum -> RenderTask
    this.renderedPages = new Map() // pageNum -> scaleKey
    this.pageViewports = new Map() // pageNum -> { widthPts, heightPts }
    this.loadToken = 0

    this.container.addEventListener('scroll', () => this.updateCurrentPage(), { passive: true })
  }

  getZoomLabel() {
    return this.zoomMode === 'fit' ? 'Fit' : Math.round(this.zoomScale * 100) + '%'
  }

  setZoom(mode, scale) {
    this.zoomMode = mode
    if (typeof scale === 'number') this.zoomScale = scale
    this.relayoutPages()
  }

  zoomIn() {
    this.zoomMode = 'manual'
    this.zoomScale = Math.min(3.0, +(this.zoomScale + 0.15).toFixed(2))
    this.relayoutPages()
  }

  zoomOut() {
    this.zoomMode = 'manual'
    this.zoomScale = Math.max(0.5, +(this.zoomScale - 0.15).toFixed(2))
    this.relayoutPages()
  }

  zoomFit() {
    this.zoomMode = 'fit'
    this.zoomScale = 1.0
    this.relayoutPages()
  }

  setViewMode(mode) {
    this.viewMode = mode === 'two-up' ? 'two-up' : 'single'
    this.container.classList.toggle('two-up', this.viewMode === 'two-up')
    this.relayoutPages()
  }

  toggleViewMode() {
    this.setViewMode(this.viewMode === 'two-up' ? 'single' : 'two-up')
    return this.viewMode
  }

  cancelAllRenders() {
    for (const task of this.renderTasks.values()) {
      try {
        task.cancel()
      } catch {
        // ignore
      }
    }
    this.renderTasks.clear()
  }

  clear(emptyHtml) {
    this.loadToken++
    this.cancelAllRenders()
    if (this.observer) {
      this.observer.disconnect()
      this.observer = null
    }
    if (this.pdfDoc) {
      try {
        this.pdfDoc.destroy()
      } catch {
        // ignore
      }
      this.pdfDoc = null
    }
    this.pdfInfo = null
    this.renderedPages.clear()
    this.pageViewports.clear()
    this.container.innerHTML = emptyHtml || ''
    this.onPageChange(null, null)
  }

  computeTargetWidth(widthPts) {
    const avail = Math.max(220, this.container.clientWidth - 28)
    const base =
      this.viewMode === 'two-up' ? Math.max(160, Math.floor((avail - 16) / 2)) : avail
    if (this.zoomMode === 'fit') return base
    return Math.max(160, Math.round(base * this.zoomScale))
  }

  async load(pdfInfo, preserveScroll = false) {
    if (!pdfInfo) {
      this.clear(
        '<div class="empty-state"><h3>No PDF yet</h3><p>Click <b>Build</b> or save a .tex file to compile and preview.</p></div>'
      )
      return
    }

    const token = ++this.loadToken
    const prevScrollTop = preserveScroll ? this.container.scrollTop : 0
    const prevMaxScroll = Math.max(1, this.container.scrollHeight - this.container.clientHeight)
    const prevRatio = preserveScroll ? prevScrollTop / prevMaxScroll : 0

    const bytes = await fetchPdfBytes(pdfInfo.pdfPath)
    if (token !== this.loadToken) return

    const loadingTask = pdfjsLib.getDocument({ data: bytes, isEvalSupported: false })
    const pdfDoc = await loadingTask.promise
    if (token !== this.loadToken) {
      pdfDoc.destroy()
      return
    }

    this.cancelAllRenders()
    if (this.observer) {
      this.observer.disconnect()
      this.observer = null
    }
    if (this.pdfDoc) {
      try {
        this.pdfDoc.destroy()
      } catch {
        // ignore
      }
    }

    this.pdfDoc = pdfDoc
    this.pdfInfo = { ...pdfInfo, pages: pdfDoc.numPages }
    this.renderedPages.clear()
    this.pageViewports.clear()

    const defaultW = pdfInfo.widthPts || 612
    const defaultH = pdfInfo.heightPts || 792
    const cssW = this.computeTargetWidth(defaultW)
    const cssH = Math.round(cssW * (defaultH / defaultW))

    this.container.innerHTML = ''
    this.observer = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          if (entry.isIntersecting) {
            const p = Number(entry.target.dataset.page)
            if (p) void this.renderPage(p, entry.target, token)
          }
        }
      },
      { root: this.container, rootMargin: '600px 0px' }
    )

    for (let p = 1; p <= pdfDoc.numPages; p++) {
      const card = document.createElement('div')
      card.className = 'page-card'
      card.dataset.page = String(p)
      card.style.width = cssW + 'px'
      card.style.height = cssH + 'px'

      const canvas = document.createElement('canvas')
      canvas.className = 'pdf-canvas'
      card.appendChild(canvas)

      const textLayer = document.createElement('div')
      textLayer.className = 'textLayer'
      card.appendChild(textLayer)

      const highlightLayer = document.createElement('div')
      highlightLayer.className = 'synctex-layer'
      card.appendChild(highlightLayer)

      const tag = document.createElement('span')
      tag.className = 'page-num-tag'
      tag.textContent = String(p)
      card.appendChild(tag)

      // Inverse SyncTeX: Double-click or Cmd/Ctrl+Click on any page
      const handleSyncClick = (ev) => {
        const rect = card.getBoundingClientRect()
        const relX = (ev.clientX - rect.left) / rect.width
        const relY = (ev.clientY - rect.top) / rect.height
        const dims = this.pageViewports.get(p) || { widthPts: defaultW, heightPts: defaultH }
        const xPts = Math.max(0, Math.min(dims.widthPts, relX * dims.widthPts))
        const yPts = Math.max(0, Math.min(dims.heightPts, relY * dims.heightPts))

        // Visual ripple feedback
        const dot = document.createElement('div')
        dot.className = 'sync-click-dot'
        dot.style.left = ev.clientX - rect.left + 'px'
        dot.style.top = ev.clientY - rect.top + 'px'
        highlightLayer.appendChild(dot)
        setTimeout(() => dot.remove(), 700)

        this.onInverseSync({ page: p, x: xPts, y: yPts })
      }

      card.addEventListener('dblclick', (ev) => {
        ev.preventDefault()
        handleSyncClick(ev)
      })
      card.addEventListener('click', (ev) => {
        if (ev.metaKey || ev.ctrlKey) {
          ev.preventDefault()
          handleSyncClick(ev)
        }
      })

      this.container.appendChild(card)
      this.observer.observe(card)
    }

    if (preserveScroll && prevRatio > 0) {
      requestAnimationFrame(() => {
        const maxScroll = Math.max(0, this.container.scrollHeight - this.container.clientHeight)
        this.container.scrollTop = Math.round(prevRatio * maxScroll)
        this.updateCurrentPage()
      })
    } else {
      this.updateCurrentPage()
    }
  }

  relayoutPages() {
    if (!this.pdfDoc || !this.pdfInfo) return
    const token = this.loadToken
    const defaultW = this.pdfInfo.widthPts || 612
    const defaultH = this.pdfInfo.heightPts || 792
    this.renderedPages.clear()
    this.cancelAllRenders()

    const cards = this.container.querySelectorAll('.page-card')
    for (const card of cards) {
      const p = Number(card.dataset.page)
      const dims = this.pageViewports.get(p) || { widthPts: defaultW, heightPts: defaultH }
      const cssW = this.computeTargetWidth(dims.widthPts)
      const cssH = Math.round(cssW * (dims.heightPts / dims.widthPts))
      card.style.width = cssW + 'px'
      card.style.height = cssH + 'px'
    }

    // Re-render currently visible pages immediately
    const vRect = this.container.getBoundingClientRect()
    for (const card of cards) {
      const r = card.getBoundingClientRect()
      if (r.bottom >= vRect.top - 500 && r.top <= vRect.bottom + 500) {
        const p = Number(card.dataset.page)
        if (p) void this.renderPage(p, card, token)
      }
    }
  }

  async renderPage(pageNum, card, token) {
    if (!this.pdfDoc || token !== this.loadToken) return

    const page = await this.pdfDoc.getPage(pageNum)
    if (token !== this.loadToken) return

    const unscaled = page.getViewport({ scale: 1 })
    this.pageViewports.set(pageNum, { widthPts: unscaled.width, heightPts: unscaled.height })

    const cssW = this.computeTargetWidth(unscaled.width)
    const scale = cssW / unscaled.width
    const scaleKey = scale.toFixed(4)
    if (this.renderedPages.get(pageNum) === scaleKey) return

    const viewport = page.getViewport({ scale })
    card.style.width = Math.round(viewport.width) + 'px'
    card.style.height = Math.round(viewport.height) + 'px'

    const existingTask = this.renderTasks.get(pageNum)
    if (existingTask) {
      try {
        existingTask.cancel()
      } catch {
        // ignore
      }
    }

    const canvas = card.querySelector('canvas.pdf-canvas')
    const outputScale = Math.min(window.devicePixelRatio || 2, 3)
    canvas.width = Math.floor(viewport.width * outputScale)
    canvas.height = Math.floor(viewport.height * outputScale)
    canvas.style.width = Math.round(viewport.width) + 'px'
    canvas.style.height = Math.round(viewport.height) + 'px'

    const ctx = canvas.getContext('2d')
    const transform = outputScale !== 1 ? [outputScale, 0, 0, outputScale, 0, 0] : null
    const renderTask = page.render({ canvasContext: ctx, viewport, transform })
    this.renderTasks.set(pageNum, renderTask)

    try {
      await renderTask.promise
      if (token !== this.loadToken) return
      this.renderedPages.set(pageNum, scaleKey)

      // Render selectable text layer
      const textLayerDiv = card.querySelector('.textLayer')
      if (textLayerDiv && pdfjsLib.TextLayer) {
        textLayerDiv.innerHTML = ''
        textLayerDiv.style.setProperty('--scale-factor', String(scale))
        const textContent = await page.getTextContent()
        if (token !== this.loadToken) return
        const tl = new pdfjsLib.TextLayer({
          textContentSource: textContent,
          container: textLayerDiv,
          viewport
        })
        await tl.render()
      }
    } catch (err) {
      if (err && err.name !== 'RenderingCancelledException') {
        console.error('PDF.js render error on page', pageNum, err)
      }
    } finally {
      if (this.renderTasks.get(pageNum) === renderTask) {
        this.renderTasks.delete(pageNum)
      }
    }
  }

  updateCurrentPage() {
    if (!this.pdfInfo) {
      this.onPageChange(null, null)
      return
    }
    const cards = this.container.querySelectorAll('.page-card')
    if (!cards.length) return
    const vRect = this.container.getBoundingClientRect()
    const midY = vRect.top + vRect.height * 0.35
    let current = 1
    for (const card of cards) {
      const r = card.getBoundingClientRect()
      if (r.top <= midY) {
        current = Number(card.dataset.page) || current
      } else {
        break
      }
    }
    this.onPageChange(current, this.pdfInfo.pages)
  }

  highlightLocation(hit) {
    if (!hit || !this.pdfInfo) return
    const card = this.container.querySelector(`.page-card[data-page="${hit.page}"]`)
    if (!card) return

    const dims = this.pageViewports.get(hit.page) || {
      widthPts: this.pdfInfo.widthPts || 612,
      heightPts: this.pdfInfo.heightPts || 792
    }
    const cssW = card.clientWidth || this.computeTargetWidth(dims.widthPts)
    const cssH = card.clientHeight || Math.round(cssW * (dims.heightPts / dims.widthPts))
    const sx = cssW / dims.widthPts
    const sy = cssH / dims.heightPts

    const leftPx = Math.max(0, hit.h * sx - 4)
    const heightPx = Math.max(14, hit.H * sy + 6)
    const topPx = Math.max(0, (hit.v - hit.H) * sy - 3)
    const widthPx = Math.min(cssW - leftPx, Math.max(36, hit.W * sx + 8))

    // Smoothly scroll so the highlighted box is centered in the viewer
    const targetScrollTop =
      card.offsetTop + topPx - this.container.clientHeight * 0.35
    this.container.scrollTo({
      top: Math.max(0, targetScrollTop),
      behavior: 'smooth'
    })

    const layer = card.querySelector('.synctex-layer')
    if (!layer) return
    const box = document.createElement('div')
    box.className = 'synctex-highlight'
    box.style.left = leftPx + 'px'
    box.style.top = topPx + 'px'
    box.style.width = widthPx + 'px'
    box.style.height = heightPx + 'px'
    layer.appendChild(box)
    setTimeout(() => box.remove(), 2000)
  }
}

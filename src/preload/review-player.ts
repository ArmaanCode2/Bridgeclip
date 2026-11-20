import { ipcRenderer } from 'electron'

/**
 * Runs only in Director review's player view (HyperFrames' player page), never in BridgeClip's own
 * window. While pointing is on, it draws the box, circle or click over the player and sends its place,
 * in the page's CSS pixels, to BridgeClip. Nothing is exposed to the page.
 */

type Shape = 'box' | 'circle' | 'point'

let shape: Shape | null = null
let layer: HTMLDivElement | null = null
let mark: HTMLDivElement | null = null
let start: { x: number; y: number } | null = null

function place(x: number, y: number, w: number, h: number, round: boolean): void {
  if (!mark) return
  Object.assign(mark.style, { display: 'block', left: `${x}px`, top: `${y}px`, width: `${w}px`, height: `${h}px`, borderRadius: round ? '50%' : '6px' })
}

function ensureLayer(): void {
  if (layer?.isConnected) return
  layer = document.createElement('div')
  Object.assign(layer.style, { position: 'fixed', inset: '0', zIndex: '2147483647', cursor: 'crosshair', pointerEvents: 'none', touchAction: 'none' })
  mark = document.createElement('div')
  Object.assign(mark.style, {
    position: 'absolute', display: 'none', pointerEvents: 'none', border: '3px solid #ffd244',
    boxShadow: '0 0 0 1px rgba(0,0,0,0.7), 0 0 0 9999px rgba(0,0,0,0.28)'
  })
  layer.appendChild(mark)
  layer.addEventListener('pointerdown', (event) => {
    if (!shape || event.button !== 0) return
    event.preventDefault()
    event.stopPropagation()
    layer?.setPointerCapture(event.pointerId)
    start = { x: event.clientX, y: event.clientY }
    if (shape !== 'point') place(start.x, start.y, 0, 0, shape === 'circle')
  })
  layer.addEventListener('pointermove', (event) => {
    if (!start || !shape || shape === 'point') return
    place(Math.min(start.x, event.clientX), Math.min(start.y, event.clientY), Math.abs(event.clientX - start.x), Math.abs(event.clientY - start.y), shape === 'circle')
  })
  layer.addEventListener('pointerup', (event) => {
    if (!start || !shape) return
    event.preventDefault()
    const x = Math.min(start.x, event.clientX)
    const y = Math.min(start.y, event.clientY)
    const w = Math.abs(event.clientX - start.x)
    const h = Math.abs(event.clientY - start.y)
    start = null
    // A drag shorter than a few pixels is a click.
    const drawn: Shape = shape === 'point' || (w < 6 && h < 6) ? 'point' : shape
    if (drawn === 'point') place(event.clientX - 14, event.clientY - 14, 28, 28, true)
    ipcRenderer.send('review-player:shape', drawn === 'point' ? { shape: drawn, x: event.clientX, y: event.clientY, w: 0, h: 0 } : { shape: drawn, x, y, w, h })
  })
  document.documentElement.appendChild(layer)
}

/** The layer always shows its mark; it takes the pointer only while pointing is on, so the player's own controls work otherwise. */
function show(): void {
  ensureLayer()
  if (layer) layer.style.pointerEvents = shape ? 'auto' : 'none'
}

ipcRenderer.on('review-player:mode', (_event, next: unknown) => {
  // Turning pointing off keeps the last mark on screen until the note is saved or dropped (clear).
  shape = next === 'box' || next === 'circle' || next === 'point' ? next : null
  start = null
  if (document.readyState === 'loading') window.addEventListener('DOMContentLoaded', show, { once: true })
  else show()
})

ipcRenderer.on('review-player:clear', () => {
  if (mark) mark.style.display = 'none'
})

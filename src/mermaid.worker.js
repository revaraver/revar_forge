// The self-contained distribution includes every diagram type in this worker.
import 'mermaid/dist/mermaid.min.js'

const config = { startOnLoad: false, securityLevel: 'stricter', imageLabels: false, theme: 'auto' }
self.onmessage = async ({ data: text }) => {
  try {
    const { svg, width, height, diagramType } = await self.mermaid.render('forge', text, { config })
    const image = new Blob([svg], { type: 'image/svg+xml' })
    self.postMessage({ image, width, height, diagramType })
  } catch (error) {
    self.postMessage({ error: String(error.message || error).slice(0, 500) })
  }
}

import { soundRecipes } from './soundBank'

/** Works out the garden's sounds beside the page, so that starting them never holds up a frame. */
for (const { name, make } of soundRecipes()) {
  const sides = make()
  self.postMessage({ name, sides }, { transfer: sides.map(side => side.buffer) })
}
self.postMessage(null)

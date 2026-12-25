// Gathers what the app loads at run time into public/: the film engine and its shaders, the RAW decoder,
// the film list, and the camera sensitivities. Build the engine, decoder and denoiser first (see README.md).
import { createHash } from 'node:crypto'
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const studio = join(dirname(fileURLToPath(import.meta.url)), '..')
const root = join(studio, '..')
const out = join(studio, 'public')
const json = (path) => JSON.parse(readFileSync(path, 'utf8'))

for (const [from, to] of [['web/public/vogel', 'engine'], ['web/public/raw', 'raw']]) {
  if (!existsSync(join(root, from))) throw new Error(`${from} is missing: build it first`)
  rmSync(join(out, to), { recursive: true, force: true })
  cpSync(join(root, from), join(out, to), { recursive: true })
}
if (!existsSync(join(out, 'models/nafnet-sidd-32.onnx'))) throw new Error('The video denoiser is missing: run tools/build-denoise-model.py first')
rmSync(join(out, 'engine/shaders/wgsl'), { recursive: true, force: true }) // the bundle has them all
mkdirSync(join(out, 'data'), { recursive: true })
// What the app draws with the engine and keeps in the browser is drawn anew when any of these change.
const engine = createHash('sha1')
for (const file of ['vogel.wasm', 'full_catalog.ffpack', 'rec2020-reflectance-prior.coeff', 'shaders/wgsl-bundle.json']) engine.update(readFileSync(join(out, 'engine', file)))
writeFileSync(join(out, 'data/engine.txt'), engine.digest('hex'))

const ISO = {
  aerocolor2460: 125, aerochrome1443: 400, doublex5222: 250, infraredcolor: 400, instaxmini: 800,
  instaxwide: 800, lomochromemetropolis: 200, lomochromepurple: 400, lomochrometurquoise: 200,
}
const stocks = join(root, 'Sources/FotufilmCore/Stocks')
const films = readdirSync(stocks).filter((f) => f.endsWith('.json') && !f.startsWith('example-')).map((file) => {
  const s = json(join(stocks, file))
  const [maker, type = ''] = s.subtitle.split(' · ')
  const cine = /motion picture/i.test(s.subtitle) || s.id.startsWith('cinestill')
  const kind = s.isMonochrome ? 'bw' : s.isReversal ? 'slide' : cine ? 'cine' : 'color'
  return {
    id: s.id,
    name: s.name,
    maker,
    kind,
    type: s.isMonochrome ? 'Black and white' : s.isReversal ? 'Slide'
      : /instant/.test(type) ? 'Instant' : /motion/.test(type) ? 'Motion picture' : 'Color negative',
    iso: ISO[s.id] ?? Number(/(\d{2,4})(?!\d)/.exec(`${s.id} ${s.name}`)?.[1] ?? 400),
    format: s.nativeFormatID ?? '35mm',
    tungsten: ['vision500t', 'vision200t', 'cinestill800t', 'eterna500', 'eternavivid500'].includes(s.id),
    push: (s.development?.conditions ?? []).map((c) => c.stops),
  }
})
writeFileSync(join(out, 'data/films.json'), JSON.stringify(films))

// Camera sensitivities, 380 to 780 nm by 5, as the engine reads them: 81 reds, 81 greens, 81 blues.
const cameras = join(root, 'Sources/FotufilmCore/CameraProfiles')
const curves = []
const models = {}
const key = (make, model) => `${make} ${model}`.toLowerCase().replace(/\s+/g, ' ')
for (const file of readdirSync(cameras).filter((f) => f.endsWith('.json'))) {
  const { header, spectral_data: data } = json(join(cameras, file))
  const rows = Object.entries(data.data.main).sort((a, b) => a[0] - b[0])
  if (rows.length !== 81) throw new Error(`${file} has ${rows.length} wavelengths`)
  const model = header.model.replace(/^(EOS R\d+)m(\d)$/, (_, name, mark) => `${name} Mark ${'I'.repeat(mark)}`)
  models[key(header.manufacturer, model)] = { curve: curves.length, measured: true }
  models[key(header.manufacturer, header.model)] ??= models[key(header.manufacturer, model)]
  curves.push([0, 1, 2].flatMap((c) => rows.map(([, v]) => Number(v[c].toPrecision(4)))))
}
// Nobody has published measurements of these three. Each borrows the camera whose Adobe color matrix in LibRaw is
// the same number for number, which is as close as two sensors' color gets.
for (const [model, like] of [['EOS R8', 'EOS R6 Mark II'], ['EOS R50', 'EOS R10'], ['EOS R5 C', 'EOS R5']]) {
  const source = models[key('Canon', like)]
  if (!source) throw new Error(`no measurements for ${like}`)
  models[key('Canon', model)] = { curve: source.curve, measured: false, like: `Canon ${like}` }
}
writeFileSync(join(out, 'data/cameras.json'), JSON.stringify({ models, curves }))
// The terms of everything the site serves.
const licenses = join(out, 'licenses')
rmSync(licenses, { recursive: true, force: true })
mkdirSync(licenses, { recursive: true })
for (const [from, to] of [
  ['LICENSE', 'film-engine-Apache-2.0.txt'], ['NOTICE', 'film-engine-NOTICE.txt'], ['THIRD_PARTY_NOTICES.md', 'film-engine-third-party.txt'],
  ['licenses/FILM-PROFILES.txt', 'film-profiles.txt'], ['licenses/CC-BY-SA-4.0.txt', 'film-profiles-CC-BY-SA-4.0.txt'],
  ['Sources/FotufilmCore/CameraProfiles/LICENSE', 'camera-profiles-Apache-2.0.txt'],
  ['studio/node_modules/@fontsource-variable/inter/LICENSE', 'inter-OFL-1.1.txt'], ['studio/node_modules/react/LICENSE', 'react-MIT.txt'],
  ['studio/node_modules/mediabunny/LICENSE', 'mediabunny-MPL-2.0.txt'], ['studio/node_modules/immer/LICENSE', 'immer-MIT.txt'],
  ['studio/node_modules/@shiguredo/rnnoise-wasm/LICENSE', 'rnnoise-wasm-Apache-2.0.txt'],
  // These ship no license file in their packages, so copies of the originals are kept here.
  ...readdirSync(join(studio, 'licenses')).map((file) => [`studio/licenses/${file}`, file]),
]) cpSync(join(root, from), join(licenses, to))
for (const file of readdirSync(join(out, 'raw')).filter((f) => !/\.(mjs|wasm|json)$/.test(f))) cpSync(join(out, 'raw', file), join(licenses, `raw-decoder-${file}`))
writeFileSync(join(licenses, 'index.html'), `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>Licenses</title>
<style>body{font:15px/1.6 system-ui;max-width:640px;margin:40px auto;padding:0 20px;background:#1b1b1b;color:#dcdcdc}a{color:#e8a33d}</style>
<h1>Licenses</h1><ul>${readdirSync(licenses).sort().map((f) => `<li><a href="${f}">${f.replace(/\.txt$/, '')}</a></li>`).join('')}</ul>`)
console.log(`${films.length} films, ${Object.keys(models).length} camera names, ${curves.length} sensors`)

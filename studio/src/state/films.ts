export type FilmKind = 'color' | 'slide' | 'cine' | 'bw'

export interface FilmInfo {
  id: string
  name: string
  maker: string
  kind: FilmKind
  type: string
  iso: number
  format: string
  tungsten: boolean
  push: number[]
}

export const FORMATS: { id: string; name: string; short: number; long: number }[] = [
  { id: 'super8', name: 'Super 8', short: 4.01, long: 5.79 },
  { id: '16mm', name: '16 mm', short: 7.4, long: 12.5 },
  { id: 'super35', name: 'Super 35', short: 18.7, long: 24.9 },
  { id: '35mm', name: '35 mm', short: 24, long: 36 },
  { id: '120', name: '120, 6 × 6', short: 56, long: 56 },
  { id: '4x5', name: '4 × 5 in sheet', short: 95, long: 120 },
  { id: 'instaxmini', name: 'instax mini', short: 46, long: 62 },
  { id: 'instaxsquare', name: 'instax square', short: 62, long: 62 },
  { id: 'instaxwide', name: 'instax wide', short: 62, long: 99 },
]

/** What the film is seen on. `for` says which films it suits. */
export const MEDIA: { id: string; name: string; for: ('negative' | 'slide' | 'bw')[] }[] = [
  { id: 'ektacolor-edge', name: 'Kodak Ektacolor Edge', for: ['negative'] },
  { id: 'endura-premier', name: 'Kodak Endura Premier', for: ['negative'] },
  { id: 'crystal-archive', name: 'Fuji Crystal Archive', for: ['negative'] },
  { id: 'vision2383', name: 'Kodak Vision 2383 print film', for: ['negative'] },
  { id: 'vision2393', name: 'Kodak Vision 2393 print film', for: ['negative'] },
  { id: 'eterna-cp', name: 'Fuji Eterna CP print film', for: ['negative'] },
  { id: 'eterna-cp-3521xd', name: 'Fuji Eterna CP 3521XD', for: ['negative'] },
  { id: 'exr-5386', name: 'Kodak EXR 5386 print film', for: ['negative'] },
  { id: 'agfa-cp30', name: 'Agfa CP30 print film', for: ['negative'] },
  { id: 'vc_bw_multigrade', name: 'Multigrade paper', for: ['bw'] },
  { id: 'lab-scan', name: 'Lab scan', for: ['negative'] },
  { id: 'telecine', name: 'Telecine', for: ['negative'] },
  { id: 'screen', name: 'Direct scan', for: ['negative', 'slide', 'bw'] },
  { id: 'ilfochrome-clm-1k', name: 'Ilfochrome, low contrast', for: ['slide'] },
  { id: 'ilfochrome-cps-1k', name: 'Ilfochrome Classic', for: ['slide'] },
  { id: 'negative', name: 'The negative itself', for: ['negative', 'bw'] },
]

const ETERNA = new Set(['eterna500', 'eternavivid500', 'reala500d', 'f64d'])

export const family = (film: FilmInfo) => (film.kind === 'bw' ? 'bw' : film.kind === 'slide' ? 'slide' : 'negative')

export function usualMedium(film: FilmInfo): string {
  if (film.kind === 'slide' || film.id === 'phoenix200') return 'screen'
  if (film.kind === 'bw') return 'vc_bw_multigrade'
  if (ETERNA.has(film.id)) return 'eterna-cp'
  if (film.kind === 'cine' && !film.id.startsWith('cinestill')) return 'vision2383'
  return 'ektacolor-edge'
}

export const mediumName = (id: string) => MEDIA.find((m) => m.id === id)?.name ?? id

let loaded: Promise<FilmInfo[]> | undefined
export let FILMS: FilmInfo[] = []
export const loadFilms = (base = document.baseURI) =>
  (loaded ??= fetch(new URL('data/films.json', base)).then(async (r) => {
    if (!r.ok) throw new Error('The film list could not be loaded.')
    // Popular films first, then the rest by name.
    const first = ['portra400', 'gold200', 'portra160', 'portra800', 'ektar100', 'ultramax400', 'velvia50', 'provia100f',
      'kodachrome64', 'ektachromee100', 'cinestill800t', 'vision500t', 'trix400', 'hp5plus400', 'tmax100', 'superia400',
      'pro400h', 'velvia100', 'cinestill400d', 'cinestill50d', 'vision250d']
    const rank = (id: string) => (first.indexOf(id) + 1 || 999)
    FILMS = ((await r.json()) as FilmInfo[]).sort((a, b) => rank(a.id) - rank(b.id) || a.name.localeCompare(b.name))
    return FILMS
  }).catch((error) => {
    loaded = undefined
    throw error
  }))
export const filmById = (id: string | null) => FILMS.find((f) => f.id === id)

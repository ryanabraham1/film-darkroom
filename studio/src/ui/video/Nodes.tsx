// The nodes of a grade, wired from the footage on the left to the finished picture on the right.
import { useEffect, useRef, useState, type PointerEvent as P } from 'react'
import { notify } from '../../state/library'
import { addNode, addVersion, connect, copyGrade, disconnect, dropVersion, giveGrade, groupPicked, pasteGrade, pickedPictures, pickVersion, removeNode, resetGrade, resetNode, setGroup, setLevel, tidyGraph } from '../../video/commands'
import { IN, OUT, untouched, type GradeNode, type Graph } from '../../video/model'
import { selects } from '../../video/params'
import { filmById } from '../../state/films'
import { currentClip, currentGraph, currentNode, editGraph, put, useVideo, video } from '../../video/store'
import { askName, dragging, Grip, Menu } from './controls'

const [NW, NH] = [108, 50]
const PADX = 74
const PADY = 14

export const nameOf = (n: GradeNode, i: number) => n.name || (n.kind === 'parallel' ? 'Side by side' : n.kind === 'layer' ? 'Layers' : `Node ${i + 1}`)
/** In a few words, what a node does. */
function does(n: GradeNode): string {
  if (n.kind !== 'grade') return n.kind === 'layer' ? 'Stacked' : 'Mixed evenly'
  if (untouched(n)) return 'Empty'
  const list: string[] = []
  if (n.film.id) list.push(filmById(n.film.id)?.name ?? 'Film')
  if (n.lut) list.push(video().luts.find((l) => l.id === n.lut)?.name ?? 'LUT')
  if (n.keyer.on) list.push('Color key')
  if (n.windows.length) list.push(n.windows.length > 1 ? `${n.windows.length} windows` : 'Window')
  if (n.subject !== 'off') list.push(n.subject === 'subject' ? 'Subject' : 'Background')
  if (Object.entries(n.fx).some(([k, v]) => v && ['grain', 'halation', 'glow', 'vignette', 'fringe', 'distort', 'weave', 'dust', 'scratches', 'flicker', 'pixelate', 'posterize'].includes(k))) list.push('Effects')
  if (n.noise.luma || n.noise.color || n.noise.frames) list.push('Denoise')
  return list.join(', ') || 'Graded'
}

function Wires({ g, at }: { g: Graph; at: (id: string, side: 'in' | 'out' | 'keyin' | 'keyout', slot?: number, of?: number) => [number, number] }) {
  return <>{g.edges.map((e) => {
    const into = g.edges.filter((x) => x.to === e.to && !x.key).sort((a, b) => a.slot - b.slot)
    const [x0, y0] = at(e.from, e.key ? 'keyout' : 'out')
    const [x1, y1] = at(e.to, e.key ? 'keyin' : 'in', into.indexOf(e), into.length)
    const bend = Math.max(18, Math.abs(x1 - x0) / 2)
    // Past a node that is in the way a wire goes under it, in the gap to the next row.
    const past = g.nodes.filter((n) => n.id !== e.from && n.id !== e.to && n.x + PADX > x0 && n.x + PADX + NW < x1 && n.y + PADY < Math.max(y0, y1) + 8 && n.y + PADY + NH > Math.min(y0, y1) - 8)
    const lane = Math.max(...past.map((n) => n.y)) + PADY + NH + (e.key ? 9 : 5)
    return <path key={`${e.from}${e.to}${e.key}${e.slot}`} data-key={e.key} d={past.length ? `M${x0} ${y0}C${x0 + 16} ${y0} ${x0 + 4} ${lane} ${x0 + 26} ${lane}L${x1 - 26} ${lane}C${x1 - 4} ${lane} ${x1 - 16} ${y1} ${x1} ${y1}` : `M${x0} ${y0}C${x0 + bend} ${y0} ${x1 - bend} ${y1} ${x1} ${y1}`} onDoubleClick={() => disconnect(e.from, e.to, e.key)}><title>{e.key ? 'Selection. ' : ''}Double-click to disconnect</title></path>
  })}</>
}

export function Nodes() {
  const g = useVideo((s) => currentGraph(s))
  const now = useVideo((s) => currentNode(s)?.id)
  const clip = useVideo((s) => currentClip(s))
  const level = useVideo((s) => s.level)
  const groups = useVideo((s) => s.project!.groups)
  const copied = useVideo((s) => !!s.copiedGrade)
  const box = useRef<HTMLDivElement>(null)
  const [wire, setWire] = useState<{ from: string; key: boolean; x: number; y: number } | null>(null)
  const [naming, setNaming] = useState<string | null>(null)
  useEffect(() => { box.current?.querySelector('.node[aria-pressed=true]')?.scrollIntoView({ block: 'nearest', inline: 'nearest' }) }, [now])
  const index = new Map(g?.nodes.map((n, i) => [n.id, i]))
  const wide = Math.max(0, ...(g?.nodes.map((n) => n.x) ?? [])) + NW + PADX * 2
  const tall = Math.max(0, ...(g?.nodes.map((n) => n.y) ?? [])) + NH + PADY * 2
  // In and Out are level with the ports of the first row, so that a plain chain is a straight line.
  const mid = PADY + 18
  const at = (id: string, side: 'in' | 'out' | 'keyin' | 'keyout', slot = 0, of = 1): [number, number] => {
    if (id === IN) return [PADX - 34, mid]
    if (id === OUT) return [wide - PADX + 34, side === 'keyin' ? mid + 22 : mid]
    const n = g!.nodes.find((x) => x.id === id)
    if (!n) return [0, 0]
    const [x, y] = [n.x + PADX, n.y + PADY]
    return side === 'in' ? [x, y + (NH - 14) * ((slot + 1) / (of + 1))] : side === 'out' ? [x + NW, y + 18] : side === 'keyin' ? [x, y + NH - 9] : [x + NW, y + NH - 9]
  }
  const start = (e: P, from: string, key: boolean) => {
    e.stopPropagation()
    const spot = (ev: PointerEvent) => { const r = box.current!.firstElementChild!.getBoundingClientRect(); return { x: ev.clientX - r.left, y: ev.clientY - r.top } }
    dragging(e, (_x, _y, ev) => setWire({ from, key, ...spot(ev) }), () => setWire(null))
    const el = e.currentTarget
    const up = (ev: Event) => {
      el.removeEventListener('pointerup', up)
      const p = ev as PointerEvent
      const to = document.elementsFromPoint(p.clientX, p.clientY).map((x) => (x as HTMLElement).closest<HTMLElement>('[data-node]')?.dataset.node).find((x) => x && x !== from)
      if (!to || to === IN) return
      const why = connect(from, to, key)
      if (why) notify(why)
    }
    el.addEventListener('pointerup', up)
  }
  const group = groups.find((x) => x.id === clip?.group)
  return (
    <section className="nodes" aria-label="Nodes">
      <Grip name="nodes" label="Height of the nodes" min={120} />
      <div className="nodebar">
        <span className="segments" role="group" aria-label="What is graded">
          <button aria-pressed={level === 'clip'} onClick={() => setLevel('clip')}>Clip</button>
          <button aria-pressed={level === 'group'} disabled={!clip} title="Every clip in the group gets this grade after its own" onClick={async () => { if (group) return setLevel('group'); const name = await askName(`A group for ${pickedPictures().length > 1 ? `the ${pickedPictures().length} picked clips` : 'this clip'}`, `Group ${groups.length + 1}`); if (name) groupPicked(name) }}>{group ? group.name : 'Group'}</button>
          <button aria-pressed={level === 'timeline'} title="A grade over everything" onClick={() => setLevel('timeline')}>Timeline</button>
        </span>
        {level === 'clip' && clip && clip.versions.length > 0 && (
          <Menu className="chip" label={clip.versions[clip.version]?.name ?? 'Grade 1'} title="Versions of this clip's grade">{() => <>
            {clip.versions.map((v, i) => <button key={v.id} role="menuitemradio" aria-checked={i === clip.version} onClick={() => pickVersion(i)}>{v.name}</button>)}
            <hr /><button onClick={addVersion}>New version from this one</button><button disabled={clip.versions.length < 2} onClick={dropVersion}>Delete this version</button>
          </>}</Menu>
        )}
        {level === 'group' && group && <button className="chip" onClick={() => { setGroup(null); setLevel('clip') }}>Leave group</button>}
        {level === 'clip' && !group && groups.length > 0 && clip && <Menu className="chip" label="Join group">{() => groups.map((x) => <button key={x.id} onClick={() => setGroup(x.id)}>{x.name}</button>)}</Menu>}
        <i style={{ flex: 1 }} />
        <button className="soft" disabled={!g} title="A node after this one (Alt+S)" onClick={() => addNode('after')}>Add node</button>
        <Menu label="⋯" title="More">{() => <>
          <button disabled={!g} onClick={() => addNode('before')}>Add before this one</button>
          <button disabled={!g} onClick={() => addNode('beside')}>Add side by side <kbd>Alt P</kbd></button>
          <button disabled={!g} onClick={() => addNode('layer')}>Add as a layer over it <kbd>Alt L</kbd></button>
          <button disabled={!g} onClick={() => addNode('outside')}>Add for what is outside it <kbd>Alt O</kbd></button>
          <hr />
          <button disabled={!g} onClick={() => resetNode()}>Reset this node</button>
          <button disabled={!g} onClick={() => removeNode()}>Delete this node</button>
          <button disabled={!g} onClick={() => editGraph('Arrange', (d) => tidyGraph(d))}>Arrange nodes</button>
          <hr />
          <button disabled={!g} onClick={copyGrade}>Copy grade <kbd>Ctrl C</kbd></button>
          <button disabled={!copied} onClick={pasteGrade}>Paste grade <kbd>Ctrl V</kbd></button>
          <button disabled={!g || !clip} onClick={() => { const all = video().project!.sequences.find((x) => x.id === video().project!.active)!.tracks.filter((t) => t.kind === 'video').flatMap((t) => t.clips).filter((c) => c.kind === 'media' && c.id !== clip!.id).map((c) => c.id); if (g) giveGrade(all, g, 'Give grade to all') }}>Give it to every clip</button>
          <button disabled={!g} onClick={resetGrade}>Reset the whole grade</button>
        </>}</Menu>
      </div>
      <div ref={box} className="nodefield">
        {!g ? <p className="quiet pad">There is no clip under the playhead.</p> : (
          <div style={{ width: Math.max(wide, 200), height: Math.max(tall, 100), position: 'relative', margin: 'auto' }}>
            <svg width={wide} height={tall}><Wires g={g} at={at} />{wire && (() => { const [x, y] = at(wire.from, wire.key ? 'keyout' : 'out'); return <path data-key={wire.key} d={`M${x} ${y}L${wire.x} ${wire.y}`} style={{ pointerEvents: 'none' }} /> })()}</svg>
            <span className="terminal" data-node={IN} style={{ left: PADX - 72, top: mid - 12 }}>In<b className="port" onPointerDown={(e) => start(e, IN, false)} /></span>
            <span className="terminal" data-node={OUT} style={{ left: wide - PADX + 34, top: mid - 12 }}>Out</span>
            {g.nodes.map((n) => {
              const i = index.get(n.id)!
              return (
                <div key={n.id} className="node" role="button" tabIndex={0} data-node={n.id} data-kind={n.kind} data-off={!n.on} aria-pressed={n.id === now} style={{ left: n.x + PADX, top: n.y + PADY, width: NW, height: NH }}
                  title={`${nameOf(n, i)}: ${does(n)}`}
                  onKeyDown={(e) => { if (e.key === 'Enter') put({ node: n.id }) }}
                  onDoubleClick={() => setNaming(n.id)}
                  onPointerDown={(e) => {
                    put({ node: n.id, window: null })
                    const from = [n.x, n.y]
                    let last = from
                    const set = (hold: boolean) => editGraph('Move node', (d) => { const x = d.nodes.find((y) => y.id === n.id); if (x) { x.x = last[0]; x.y = last[1] } }, hold)
                    dragging(e, (dx, dy) => { last = [Math.max(0, from[0] + dx), Math.max(0, from[1] + dy)]; set(true) }, (moved) => moved && set(false))
                  }}>
                  {naming === n.id ? <input autoFocus defaultValue={n.name} aria-label="Node name" onFocus={(e) => e.target.select()} onPointerDown={(e) => e.stopPropagation()} onKeyDown={(e) => { if (e.key === 'Enter' || e.key === 'Escape') e.currentTarget.blur(); e.stopPropagation() }} onBlur={(e) => { const name = e.target.value.trim(); setNaming(null); if (name !== n.name) editGraph('Name node', (d) => { const x = d.nodes.find((y) => y.id === n.id); if (x) x.name = name }) }} /> : <b>{nameOf(n, i)}</b>}
                  <span className="quiet">{does(n)}</span>
                  <button className="toggle" aria-label={n.on ? 'Turn off' : 'Turn on'} title={`${n.on ? 'Turn off' : 'Turn on'} (Ctrl+D)`} aria-pressed={n.on} onPointerDown={(e) => e.stopPropagation()} onClick={(e) => { e.stopPropagation(); editGraph('Node on or off', (d) => { const x = d.nodes.find((y) => y.id === n.id); if (x) x.on = !x.on }) }} />
                  <b className="port" title="Drag to another node" onPointerDown={(e) => start(e, n.id, false)} />
                  {n.kind === 'grade' && <b className="port key" data-on={selects(n)} title="This node's selection. Drag it to another node, or to Out to make the rest of the picture clear." onPointerDown={(e) => start(e, n.id, true)} />}
                </div>
              )
            })}
          </div>
        )}
      </div>
    </section>
  )
}

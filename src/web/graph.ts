import {
  UNCOMMITTED_HASH,
  type GitCommitNode,
  type GraphStyle,
  type GraphUncommittedStyle
} from '../shared/protocol.ts'

export interface GraphGridConfig {
  x: number
  y: number
  offsetX: number
  offsetY: number
  expandY: number
}

export interface GraphRenderConfig {
  colours: string[]
  style: GraphStyle
  uncommittedChanges: GraphUncommittedStyle
  grid: GraphGridConfig
}

export interface GraphPoint {
  x: number
  y: number
  connectTo?: GraphPoint
}

export interface ComputedVertex {
  id: number
  x: number
  colorIndex: number
  isCommitted: boolean
  isCurrent: boolean
  isStash: boolean
  isParentMissing: boolean
  parents: number[]
  children: number[]
}

export interface ComputedBranchLine {
  colorIndex: number
  lines: Array<{ p1: { x: number; y: number }; p2: { x: number; y: number }; isCommitted: boolean; lockedFirst: boolean }>
}

export interface GraphLayout {
  vertices: ComputedVertex[]
  branches: ComputedBranchLine[]
  maxWidth: number
  headAncestors: Set<number>
}

class InternalBranch {
  readonly colorIndex: number
  lines: Array<{ p1: { x: number; y: number }; p2: { x: number; y: number }; isCommitted: boolean; lockedFirst: boolean }> = []
  end = 0
  private numUncommitted = 0

  constructor(colorIndex: number) {
    this.colorIndex = colorIndex
  }

  addLine(p1: { x: number; y: number }, p2: { x: number; y: number }, isCommitted: boolean, lockedFirst: boolean): void {
    this.lines.push({ p1, p2, isCommitted, lockedFirst })
    if (isCommitted) {
      if (p2.x === 0 && p2.y < this.numUncommitted) this.numUncommitted = p2.y
    } else {
      this.numUncommitted++
    }
  }

  setEnd(end: number): void {
    this.end = end
  }
}

class InternalVertex {
  readonly id: number
  readonly isStash: boolean
  x = 0
  children: InternalVertex[] = []
  parents: InternalVertex[] = []
  nextParent = 0
  onBranch: InternalBranch | null = null
  isCommitted = true
  isCurrent = false
  nextX = 0
  connections: Array<{ branch: InternalBranch; connectsTo: InternalVertex | null } | null> = []

  constructor(id: number, isStash: boolean) {
    this.id = id
    this.isStash = isStash
  }

  addChild(v: InternalVertex): void {
    this.children.push(v)
  }

  addParent(v: InternalVertex): void {
    this.parents.push(v)
  }

  hasParents(): boolean {
    return this.parents.length > 0
  }

  getNextParent(): InternalVertex | null {
    return this.nextParent < this.parents.length ? this.parents[this.nextParent] : null
  }

  getLastParent(): InternalVertex | null {
    return this.nextParent < 1 ? null : this.parents[this.nextParent - 1]
  }

  registerParentProcessed(): void {
    this.nextParent++
  }

  isMerge(): boolean {
    return this.parents.length > 1
  }

  addToBranch(branch: InternalBranch, x: number): void {
    if (this.onBranch === null) {
      this.onBranch = branch
      this.x = x
    }
  }

  isNotOnBranch(): boolean {
    return this.onBranch === null
  }

  isOnThisBranch(branch: InternalBranch): boolean {
    return this.onBranch === branch
  }

  getBranch(): InternalBranch | null {
    return this.onBranch
  }

  getPoint(): { x: number; y: number } {
    return { x: this.x, y: this.id }
  }

  getNextPoint(): { x: number; y: number } {
    return { x: this.nextX, y: this.id }
  }

  getPointConnectingTo(vertex: InternalVertex | null, branch: InternalBranch): { x: number; y: number } | null {
    if (vertex === null) return null
    for (let i = 0; i < this.connections.length; i++) {
      const c = this.connections[i]
      if (c !== null && c.branch === branch && c.connectsTo === vertex) return { x: i, y: this.id }
    }
    return null
  }

  registerUnavailablePoint(x: number, vertex: InternalVertex | null, branch: InternalBranch): void {
    if (x === this.nextX) {
      this.nextX = x + 1
      this.connections[x] = { branch, connectsTo: vertex }
    }
  }

  getColorIndex(): number {
    return this.onBranch !== null ? this.onBranch.colorIndex : 0
  }
}

/**
 * Pure 1:1 implementation of VS Code Git Graph's lane-and-branch layout algorithm.
 * Safe to run in Node tests or browser frames.
 */
export function computeGraphLayout(
  commits: GitCommitNode[],
  commitHead: string | null,
  onlyFollowFirstParent: boolean,
  uncommittedStyle: GraphUncommittedStyle
): GraphLayout {
  const vertices: InternalVertex[] = []
  const branches: InternalBranch[] = []
  const availableColours: number[] = []
  const commitLookup = new Map<string, number>()

  for (let i = 0; i < commits.length; i++) {
    commitLookup.set(commits[i].hash, i)
    vertices.push(new InternalVertex(i, commits[i].stash !== null))
  }

  const nullVertex = new InternalVertex(-1, false)

  for (let i = 0; i < commits.length; i++) {
    const parents = onlyFollowFirstParent && commits[i].parents.length > 1
      ? [commits[i].parents[0]]
      : commits[i].parents
    for (const pHash of parents) {
      const pIdx = commitLookup.get(pHash)
      if (pIdx !== undefined) {
        vertices[i].addParent(vertices[pIdx])
        vertices[pIdx].addChild(vertices[i])
      } else if (!onlyFollowFirstParent) {
        vertices[i].addParent(nullVertex)
      }
    }
  }

  // Mark uncommitted & current (HEAD)
  const hasUncommitted = commits.length > 0 && commits[0].hash === UNCOMMITTED_HASH
  if (hasUncommitted) {
    vertices[0].isCommitted = false
    if (uncommittedStyle === 'open-circle-at-uncommitted') {
      vertices[0].isCurrent = true
    } else if (commitHead && commitLookup.has(commitHead)) {
      vertices[commitLookup.get(commitHead)!].isCurrent = true
    }
  } else if (commitHead && commitLookup.has(commitHead)) {
    vertices[commitLookup.get(commitHead)!].isCurrent = true
  }

  const getAvailableColour = (startAt: number): number => {
    for (let i = 0; i < availableColours.length; i++) {
      if (startAt > availableColours[i]) return i
    }
    availableColours.push(0)
    return availableColours.length - 1
  }

  const determinePath = (startAt: number): void => {
    let i = startAt
    let vertex = vertices[i]
    let parentVertex = vertex.getNextParent()
    let lastPoint = vertex.isNotOnBranch() ? vertex.getNextPoint() : vertex.getPoint()

    if (parentVertex !== null && parentVertex.id !== -1 && vertex.isMerge() && !vertex.isNotOnBranch() && !parentVertex.isNotOnBranch()) {
      let foundPointToParent = false
      const parentBranch = parentVertex.getBranch()!
      for (i = startAt + 1; i < vertices.length; i++) {
        const curVertex = vertices[i]
        const curPoint = curVertex.getPointConnectingTo(parentVertex, parentBranch)
        if (curPoint !== null) {
          foundPointToParent = true
        } else {
          const nextPt = curVertex.getNextPoint()
          if (curVertex === parentVertex) {
            const targetPt = curVertex.getPoint()
            parentBranch.addLine(lastPoint, targetPt, vertex.isCommitted, !foundPointToParent && startAt !== i - 1)
            break
          }
          parentBranch.addLine(lastPoint, nextPt, vertex.isCommitted, !foundPointToParent && startAt !== i - 1)
          curVertex.registerUnavailablePoint(nextPt.x, parentVertex, parentBranch)
          lastPoint = nextPt
          continue
        }
        parentBranch.addLine(lastPoint, curPoint, vertex.isCommitted, false)
        break
      }
      vertex.registerParentProcessed()
      return
    }

    const branch = new InternalBranch(getAvailableColour(startAt))
    vertex.addToBranch(branch, lastPoint.x)
    vertex.registerUnavailablePoint(lastPoint.x, vertex, branch)

    for (i = startAt + 1; i < vertices.length; i++) {
      const curVertex = vertices[i]
      if (parentVertex === curVertex) {
        const onBranch = !curVertex.isNotOnBranch()
        const curPoint = onBranch ? curVertex.getPoint() : curVertex.getNextPoint()
        branch.addLine(lastPoint, curPoint, vertex.isCommitted, onBranch && startAt !== i - 1)
        if (onBranch) {
          vertex.registerParentProcessed()
          break
        }
        curVertex.addToBranch(branch, curPoint.x)
        curVertex.registerUnavailablePoint(curPoint.x, curVertex, branch)
        lastPoint = curPoint
        vertex.registerParentProcessed()
        vertex = curVertex
        parentVertex = vertex.getNextParent()
        if (parentVertex === null) break
      } else {
        const curPoint = curVertex.getNextPoint()
        branch.addLine(lastPoint, curPoint, vertex.isCommitted, false)
        curVertex.registerUnavailablePoint(curPoint.x, parentVertex, branch)
        lastPoint = curPoint
      }
    }

    if (i === vertices.length && parentVertex !== null && parentVertex.id === -1) {
      // Parent exists beyond loaded commits: draw trailing line to bottom
      branch.addLine(lastPoint, { x: lastPoint.x, y: vertices.length }, vertex.isCommitted, false)
      vertex.registerParentProcessed()
    }

    branch.setEnd(i)
    branches.push(branch)
    availableColours[branch.colorIndex] = i
  }

  for (let i = 0; i < vertices.length; i++) {
    if (vertices[i].getNextParent() !== null || vertices[i].isNotOnBranch()) {
      determinePath(i)
    }
    while (vertices[i].getNextParent() !== null) {
      determinePath(i)
    }
  }

  let maxWidth = 0
  for (const v of vertices) {
    if (v.nextX > maxWidth) maxWidth = v.nextX
    if (v.x + 1 > maxWidth) maxWidth = v.x + 1
  }

  // Compute HEAD ancestors (for muting non-HEAD commits and tooltip)
  const headAncestors = new Set<number>()
  if (commitHead !== null) {
    const headIdx = commitLookup.get(commitHead)
    if (headIdx !== undefined) {
      const stack = [headIdx]
      while (stack.length > 0) {
        const cur = stack.pop()!
        if (headAncestors.has(cur)) continue
        headAncestors.add(cur)
        for (const p of vertices[cur].parents) {
          if (p.id >= 0 && !headAncestors.has(p.id)) {
            stack.push(p.id)
          }
        }
      }
    }
  }

  return {
    vertices: vertices.map((v) => ({
      id: v.id,
      x: v.x,
      colorIndex: v.getColorIndex(),
      isCommitted: v.isCommitted,
      isCurrent: v.isCurrent,
      isStash: v.isStash,
      isParentMissing: v.parents.some((p) => p.id === -1),
      parents: v.parents.filter((p) => p.id >= 0).map((p) => p.id),
      children: v.children.map((c) => c.id)
    })),
    branches: branches.map((b) => ({
      colorIndex: b.colorIndex,
      lines: b.lines
    })),
    maxWidth,
    headAncestors
  }
}

export function computeCommitReachableRefs(
  commitIndex: number,
  commits: GitCommitNode[],
  layout: GraphLayout
): {
  inHead: boolean
  heads: string[]
  remotes: GitCommitNode['remotes']
  tags: GitCommitNode['tags']
  stashes: string[]
} {
  // BFS upwards through children to find every branch/tag/stash that includes this commit
  const visited = new Set<number>()
  const queue = [commitIndex]
  const heads: string[] = []
  const remotes: GitCommitNode['remotes'] = []
  const tags: GitCommitNode['tags'] = []
  const stashes: string[] = []

  while (queue.length > 0) {
    const idx = queue.shift()!
    if (visited.has(idx)) continue
    visited.add(idx)
    const c = commits[idx]
    if (c) {
      for (const h of c.heads) if (!heads.includes(h)) heads.push(h)
      for (const r of c.remotes) if (!remotes.some((x) => x.name === r.name)) remotes.push(r)
      for (const t of c.tags) if (!tags.some((x) => x.name === t.name)) tags.push(t)
      if (c.stash && !stashes.includes(c.stash.selector)) stashes.push(c.stash.selector)
    }
    const v = layout.vertices[idx]
    if (v) {
      for (const childIdx of v.children) {
        if (!visited.has(childIdx)) queue.push(childIdx)
      }
    }
  }

  return {
    inHead: layout.headAncestors.has(commitIndex),
    heads,
    remotes,
    tags,
    stashes
  }
}

const SVG_NS = 'http://www.w3.org/2000/svg'

export function buildBranchSvgPaths(
  branch: ComputedBranchLine,
  config: GraphRenderConfig,
  expandedCommitIndex: number,
  expandHeight: number
): Array<{ d: string; isCommitted: boolean }> {
  const { x: gx, y: gy, offsetX, offsetY } = config.grid
  const dCurve = gy * 0.8
  const isRounded = config.style === 'rounded'

  const getY = (rowIndex: number): number => {
    const base = rowIndex * gy + offsetY
    if (expandedCommitIndex !== -1 && rowIndex > expandedCommitIndex) {
      return base + expandHeight
    }
    return base
  }

  const results: Array<{ d: string; isCommitted: boolean }> = []
  let curPath = ''
  let curCommitted = true
  let lastEnd: { x: number; y: number } | null = null

  const flush = () => {
    if (curPath) {
      results.push({ d: curPath, isCommitted: curCommitted })
      curPath = ''
      lastEnd = null
    }
  }

  for (const line of branch.lines) {
    const x1 = line.p1.x * gx + offsetX
    const y1 = getY(line.p1.y)
    const x2 = line.p2.x * gx + offsetX
    const y2 = getY(line.p2.y)

    if (curPath && (curCommitted !== line.isCommitted || !lastEnd || lastEnd.x !== x1 || lastEnd.y !== y1)) {
      flush()
    }

    if (!curPath) {
      curCommitted = line.isCommitted
      curPath = `M ${x1.toFixed(0)} ${y1.toFixed(1)}`
    }

    if (x1 === x2) {
      curPath += ` L ${x2.toFixed(0)} ${y2.toFixed(1)}`
    } else if (isRounded) {
      if (line.lockedFirst) {
        // Vertical down to near target, then curve into x2
        const midY = y2 - gy
        if (midY > y1) {
          curPath += ` L ${x1.toFixed(0)} ${midY.toFixed(1)}`
        }
        const sy = Math.max(y1, midY)
        curPath += ` C ${x1.toFixed(0)} ${(sy + dCurve).toFixed(1)}, ${x2.toFixed(0)} ${(y2 - dCurve).toFixed(1)}, ${x2.toFixed(0)} ${y2.toFixed(1)}`
      } else {
        const endCurveY = Math.min(y2, y1 + gy)
        curPath += ` C ${x1.toFixed(0)} ${(y1 + dCurve).toFixed(1)}, ${x2.toFixed(0)} ${(endCurveY - dCurve).toFixed(1)}, ${x2.toFixed(0)} ${endCurveY.toFixed(1)}`
        if (y2 > endCurveY) {
          curPath += ` L ${x2.toFixed(0)} ${y2.toFixed(1)}`
        }
      }
    } else {
      // Angular style
      const dx = Math.abs(x2 - x1)
      const bend = Math.min(gy * 0.5, dx * 0.5)
      if (line.lockedFirst) {
        const cornerY = y2 - bend
        if (cornerY > y1) curPath += ` L ${x1.toFixed(0)} ${cornerY.toFixed(1)}`
        curPath += ` L ${x2.toFixed(0)} ${y2.toFixed(1)}`
      } else {
        const cornerY = Math.min(y2, y1 + bend)
        curPath += ` L ${x2.toFixed(0)} ${cornerY.toFixed(1)}`
        if (y2 > cornerY) curPath += ` L ${x2.toFixed(0)} ${y2.toFixed(1)}`
      }
    }

    lastEnd = { x: x2, y: y2 }
  }
  flush()
  return results
}

export class GraphRenderer {
  private readonly container: HTMLElement
  private readonly svgElem: SVGSVGElement
  private groupElem: SVGGElement | null = null
  private config: GraphRenderConfig
  private layout: GraphLayout | null = null
  private commits: GitCommitNode[] = []
  private onVertexHover: (commitIndex: number, cx: number, cy: number, color: string) => void
  private onVertexOut: () => void

  constructor(
    container: HTMLElement,
    config: GraphRenderConfig,
    callbacks: {
      onVertexHover: (commitIndex: number, cx: number, cy: number, color: string) => void
      onVertexOut: () => void
    }
  ) {
    this.container = container
    this.config = config
    this.onVertexHover = callbacks.onVertexHover
    this.onVertexOut = callbacks.onVertexOut
    this.svgElem = document.createElementNS(SVG_NS, 'svg')
    this.container.appendChild(this.svgElem)
  }

  updateConfig(config: GraphRenderConfig): void {
    this.config = config
  }

  setData(commits: GitCommitNode[], layout: GraphLayout): void {
    this.commits = commits
    this.layout = layout
  }

  getContentWidth(): number {
    if (!this.layout) return 0
    return this.layout.maxWidth * this.config.grid.x + this.config.grid.offsetX + 8
  }

  getColor(colorIndex: number): string {
    const colours = this.config.colours
    return colours[colorIndex % colours.length] ?? '#0085d9'
  }

  clear(): void {
    if (this.groupElem) {
      this.svgElem.removeChild(this.groupElem)
      this.groupElem = null
    }
    this.svgElem.setAttribute('width', '0')
    this.svgElem.setAttribute('height', '0')
  }

  render(expandedCommitIndex = -1, expandHeight = 0, headerHeight = 31): void {
    if (!this.svgElem.parentNode) {
      this.container.appendChild(this.svgElem)
    }
    if (this.groupElem) {
      this.svgElem.removeChild(this.groupElem)
      this.groupElem = null
    }
    if (!this.layout || this.commits.length === 0) {
      this.svgElem.setAttribute('width', '0')
      this.svgElem.setAttribute('height', '0')
      return
    }

    const { x: gx, y: gy, offsetX, offsetY } = this.config.grid
    const width = Math.max(this.getContentWidth(), 24)
    const height = this.commits.length * gy + (expandedCommitIndex !== -1 ? expandHeight : 0) + 12

    this.svgElem.style.marginTop = `${headerHeight}px`
    this.svgElem.setAttribute('width', String(width))
    this.svgElem.setAttribute('height', String(height))

    const group = document.createElementNS(SVG_NS, 'g')
    const uncommittedDotted = this.config.uncommittedChanges === 'open-circle-at-checked-out'

    // 1. Draw all branch lines (shadow underneath + coloured line on top)
    for (const branch of this.layout.branches) {
      const colour = this.getColor(branch.colorIndex)
      const paths = buildBranchSvgPaths(branch, this.config, expandedCommitIndex, expandHeight)
      for (const seg of paths) {
        const shadow = document.createElementNS(SVG_NS, 'path')
        shadow.setAttribute('class', 'shadow')
        shadow.setAttribute('d', seg.d)
        group.appendChild(shadow)

        const line = document.createElementNS(SVG_NS, 'path')
        line.setAttribute('class', 'line')
        line.setAttribute('d', seg.d)
        line.setAttribute('stroke', seg.isCommitted ? colour : '#808080')
        if (!seg.isCommitted && uncommittedDotted) {
          line.setAttribute('stroke-dasharray', '2px')
        }
        group.appendChild(line)
      }
    }

    // 2. Draw all commit vertices
    for (const v of this.layout.vertices) {
      const cx = v.x * gx + offsetX
      const cy = v.id * gy + offsetY + (expandedCommitIndex !== -1 && v.id > expandedCommitIndex ? expandHeight : 0)
      const colour = v.isCommitted ? this.getColor(v.colorIndex) : '#808080'

      const circle = document.createElementNS(SVG_NS, 'circle')
      circle.setAttribute('cx', String(cx))
      circle.setAttribute('cy', String(cy))
      circle.setAttribute('r', v.isStash ? '4.5' : '4')
      circle.setAttribute('data-id', String(v.id))

      if (v.isCurrent) {
        circle.setAttribute('class', 'current')
        circle.setAttribute('stroke', colour)
      } else {
        circle.setAttribute('fill', colour)
        if (v.isStash) {
          circle.setAttribute('class', 'stashOuter')
        }
      }

      if (v.isCommitted) {
        circle.addEventListener('mouseenter', () => this.onVertexHover(v.id, cx, cy + headerHeight, colour))
        circle.addEventListener('mouseleave', () => this.onVertexOut())
      }

      group.appendChild(circle)

      if (v.isStash) {
        const inner = document.createElementNS(SVG_NS, 'circle')
        inner.setAttribute('cx', String(cx))
        inner.setAttribute('cy', String(cy))
        inner.setAttribute('r', '2')
        inner.setAttribute('class', 'stashInner')
        group.appendChild(inner)
      }
    }

    this.svgElem.appendChild(group)
    this.groupElem = group
  }
}

import { assert, test } from 'orca/testing'
import { DEFAULT_GRAPH_COLOURS, UNCOMMITTED_HASH, type GitCommitNode, type GitFileChange } from '../shared/protocol.ts'
import {
  abbrevCommit,
  applySpaceSubstitution,
  buildFileTree,
  buildPullRequestUrl,
  combineRefs,
  detectRemoteProvider,
  formatDate,
  formatRichText
} from '../web/format.ts'
import {
  buildBranchSvgPaths,
  computeCommitReachableRefs,
  computeGraphLayout,
  type GraphRenderConfig
} from '../web/graph.ts'
import { parseUnifiedDiff } from '../worker/dataSource.ts'
import { stripUndefined } from '../web/rpc.ts'

function makeCommit(partial: Partial<GitCommitNode> & { hash: string }): GitCommitNode {
  return {
    parents: [],
    author: 'Alice',
    email: 'alice@example.com',
    date: 1700000000,
    message: 'commit',
    heads: [],
    tags: [],
    remotes: [],
    stash: null,
    ...partial
  }
}

test('computeGraphLayout handles branch diamond, HEAD ancestors, and non-HEAD commits', () => {
  // Topology:
  // side (not ancestor of HEAD) -> base
  // merge (HEAD, main) -> [head1, feat1]
  // feat1 (feature) -> base
  // head1 -> base
  // base
  const commits: GitCommitNode[] = [
    makeCommit({ hash: 'side', parents: ['base'], heads: ['orphan-branch'] }),
    makeCommit({ hash: 'merge', parents: ['head1', 'feat1'], heads: ['main'] }),
    makeCommit({ hash: 'feat1', parents: ['base'], heads: ['feature'] }),
    makeCommit({ hash: 'head1', parents: ['base'] }),
    makeCommit({ hash: 'base', parents: [], tags: [{ name: 'v1.0', annotated: true }] })
  ]

  const layout = computeGraphLayout(commits, 'merge', false, 'open-circle-at-uncommitted')

  assert.equal(layout.vertices.length, 5)
  assert.ok(layout.maxWidth >= 2, 'Expected multiple lanes for parallel branches')
  assert.equal(layout.vertices[1].isCurrent, true)
  assert.equal(layout.headAncestors.has(0), false, 'side commit is not an ancestor of HEAD')
  assert.equal(layout.headAncestors.has(1), true)
  assert.equal(layout.headAncestors.has(2), true)
  assert.equal(layout.headAncestors.has(3), true)
  assert.equal(layout.headAncestors.has(4), true)

  // Reachable refs from base should include main, feature, orphan-branch and v1.0
  const reach = computeCommitReachableRefs(4, commits, layout)
  assert.equal(reach.inHead, true)
  assert.ok(reach.heads.includes('main'))
  assert.ok(reach.heads.includes('feature'))
  assert.ok(reach.heads.includes('orphan-branch'))
  assert.equal(reach.tags[0]?.name, 'v1.0')
})

test('computeGraphLayout respects uncommitted changes styles', () => {
  const commits: GitCommitNode[] = [
    makeCommit({ hash: UNCOMMITTED_HASH, parents: ['c1'], message: 'Uncommitted Changes (2)' }),
    makeCommit({ hash: 'c1', parents: [], heads: ['main'] })
  ]

  const styleA = computeGraphLayout(commits, 'c1', false, 'open-circle-at-uncommitted')
  assert.equal(styleA.vertices[0].isCommitted, false)
  assert.equal(styleA.vertices[0].isCurrent, true)
  assert.equal(styleA.vertices[1].isCurrent, false)

  const styleB = computeGraphLayout(commits, 'c1', false, 'open-circle-at-checked-out')
  assert.equal(styleB.vertices[0].isCommitted, false)
  assert.equal(styleB.vertices[0].isCurrent, false)
  assert.equal(styleB.vertices[1].isCurrent, true)
})

test('buildBranchSvgPaths generates rounded/angular paths and stretches inline CDV gap', () => {
  const commits: GitCommitNode[] = [
    makeCommit({ hash: 'm', parents: ['p1', 'p2'] }),
    makeCommit({ hash: 'p2', parents: ['p1'] }),
    makeCommit({ hash: 'p1', parents: [] })
  ]
  const layout = computeGraphLayout(commits, 'm', false, 'open-circle-at-uncommitted')
  const baseCfg: GraphRenderConfig = {
    colours: DEFAULT_GRAPH_COLOURS,
    style: 'rounded',
    uncommittedChanges: 'open-circle-at-uncommitted',
    grid: { x: 16, y: 24, offsetX: 12, offsetY: 12, expandY: 260 }
  }

  const roundedPaths = layout.branches.flatMap((b) => buildBranchSvgPaths(b, baseCfg, -1, 0))
  assert.ok(roundedPaths.some((p) => p.d.includes(' C ')), 'Rounded style should emit cubic Bezier commands')

  const angularPaths = layout.branches.flatMap((b) =>
    buildBranchSvgPaths(b, { ...baseCfg, style: 'angular' }, -1, 0)
  )
  assert.ok(angularPaths.every((p) => !p.d.includes(' C ')), 'Angular style should not emit cubic Bezier commands')

  // Expanding row 0 by 200px should push downstream y coordinates by 200
  const stretched = layout.branches.flatMap((b) => buildBranchSvgPaths(b, baseCfg, 0, 200))
  assert.ok(
    stretched.some((p) => p.d.includes('260.0') || p.d.includes('236.0')),
    'Expanded CDV height should stretch downstream paths'
  )
})

test('combineRefs merges matching local and remote branch names', () => {
  const res = combineRefs(
    ['main', 'dev'],
    [
      { name: 'origin/main', remote: 'origin' },
      { name: 'upstream/main', remote: 'upstream' },
      { name: 'origin/feature', remote: 'origin' }
    ],
    true
  )
  assert.deepEqual(res.heads, [
    { name: 'main', remotes: ['origin', 'upstream'] },
    { name: 'dev', remotes: [] }
  ])
  assert.deepEqual(res.remotes, [{ name: 'origin/feature', remote: 'origin' }])
})

test('buildFileTree compacts single-child folders when compactFolders is enabled', () => {
  const files: GitFileChange[] = [
    { oldFilePath: 'src/a/b/c.ts', newFilePath: 'src/a/b/c.ts', type: 'M', additions: 5, deletions: 2 },
    { oldFilePath: 'README.md', newFilePath: 'README.md', type: 'A', additions: 10, deletions: 0 }
  ]

  const compact = buildFileTree(files, true)
  assert.equal(compact.folders.length, 1)
  assert.equal(compact.folders[0].name, 'src/a/b')
  assert.equal(compact.folders[0].files[0].newFilePath, 'src/a/b/c.ts')
  assert.equal(compact.files.length, 1)

  const expanded = buildFileTree(files, false)
  assert.equal(expanded.folders[0].name, 'src')
  assert.equal(expanded.folders[0].folders[0].name, 'a')
  assert.equal(expanded.folders[0].folders[0].folders[0].name, 'b')
})

test('formatRichText escapes HTML, renders markdown, links URLs & issues, and highlights matches', () => {
  const html = formatRichText('Fix <script> **crash** on `init` for #42 see https://example.com/a', {
    markdown: true,
    linkUrls: true,
    issueLinking: { issue: '#(\\d+)', url: 'https://github.com/acme/repo/issues/$1' },
    highlightRegex: /crash/i
  })

  assert.ok(!html.includes('<script>'), 'Must escape raw HTML tags')
  assert.ok(html.includes('&lt;script&gt;'))
  assert.ok(html.includes('<b><span class="findMatch">crash</span></b>'))
  assert.ok(html.includes('<code>init</code>'))
  assert.ok(html.includes('https://github.com/acme/repo/issues/42'))
  assert.ok(html.includes('https://example.com/a'))
})

test('formatDate, abbrevCommit, space substitution, PR URL detection and unified diff parser', () => {
  assert.equal(abbrevCommit('b251726517781f32'), 'b2517265')
  assert.equal(abbrevCommit('b251726517781f32^'), 'b2517265^')
  const rel = formatDate(1700000000 - 300, 'Relative', 1700000000 * 1000)
  assert.equal(rel.value, '5 minutes ago')
  assert.match(formatDate(1700000000, 'ISO Date Only').value, /^\d{4}-\d{2}-\d{2}$/)

  assert.equal(applySpaceSubstitution('feat new branch', 'Hyphen'), 'feat-new-branch')
  assert.equal(applySpaceSubstitution('feat new branch', 'Underscore'), 'feat_new_branch')

  const detected = detectRemoteProvider('git@github.com:acme/git-graph.git')
  assert.deepEqual(detected, {
    provider: 'github',
    hostRootUrl: 'https://github.com',
    owner: 'acme',
    repo: 'git-graph'
  })

  const prUrl = buildPullRequestUrl(
    {
      provider: 'github',
      hostRootUrl: 'https://github.com',
      sourceRemote: 'origin',
      sourceOwner: 'acme',
      sourceRepo: 'git-graph',
      destRemote: 'origin',
      destOwner: 'acme',
      destRepo: 'git-graph',
      destProjectId: '',
      destBranch: 'main'
    },
    'feat/graph'
  )
  assert.equal(prUrl, 'https://github.com/acme/git-graph/compare/main...feat%2Fgraph?expand=1')

  const parsed = parseUnifiedDiff(
    [
      'diff --git a/a.ts b/a.ts',
      '--- a/a.ts',
      '+++ b/a.ts',
      '@@ -1,3 +1,3 @@',
      ' const a = 1',
      '-const b = 2',
      '+const b = 3',
      ' export { a, b }'
    ].join('\n')
  )
  assert.equal(parsed.isBinary, false)
  assert.equal(parsed.additions, 1)
  assert.equal(parsed.deletions, 1)
  assert.equal(parsed.hunks.length, 1)
  assert.equal(parsed.hunks[0].lines.length, 4)
})

test('stripUndefined removes undefined fields recursively for Orca JsonValue IPC', () => {
  const input = {
    a: 1,
    b: undefined,
    nested: { ok: true, drop: undefined, keepNull: null },
    list: [{ x: 'hi', y: undefined }]
  }
  assert.deepEqual(stripUndefined(input), {
    a: 1,
    nested: { ok: true, keepNull: null },
    list: [{ x: 'hi' }]
  })
})

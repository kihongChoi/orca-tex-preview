import * as path from 'node:path'
import { assert, mockHost, mountWorker, test } from 'orca/testing'
import * as main from './worker'

test('parseLatexDiagnostics extracts errors and warnings', () => {
  const sample = [
    'This is pdfTeX, Version 3.141592653',
    '! Undefined control sequence.',
    'l.42 \\badmacro',
    'LaTeX Warning: Reference `fig:missing\' on page 3 undefined on input line 99.',
    './main.tex:120: Missing $ inserted.'
  ].join('\n')

  const diags = main.parseLatexDiagnostics(sample)
  assert.equal(diags.length, 3)
  assert.equal(diags[0].level, 'error')
  assert.equal(diags[1].level, 'warning')
  assert.equal(diags[2].level, 'error')
})

test('parseLatexDiagnostics resolves source lines in included TeX files', () => {
  const workspace = path.resolve('paper')
  const mainTex = path.join(workspace, 'src', 'main.tex')
  const sample = [
    './main.tex:7: Missing $ inserted.',
    '"../sections/Related Work.tex":17: Undefined control sequence.',
    './sections/Results.tex:17: LaTeX Warning: Duplicate label.',
    './sections/Results.tex:17: LaTeX Warning: Duplicate label.',
    '../../external.tex:3: Error from outside the workspace.',
    'LaTeX Warning: References may have changed.'
  ].join('\n')

  const diagnostics = main.parseLatexDiagnostics(sample, mainTex, workspace)
  assert.equal(diagnostics.length, 5)
  assert.deepEqual(diagnostics.map((diagnostic) => diagnostic.location), [
    { filePath: mainTex, line: 7 },
    { filePath: path.join(workspace, 'sections', 'Related Work.tex'), line: 17 },
    { filePath: path.join(workspace, 'src', 'sections', 'Results.tex'), line: 17 },
    undefined,
    undefined
  ])
  assert.equal(diagnostics[2].level, 'warning')
})

test('parseSynctexView parses page and bounding box', () => {
  const sample = [
    'This is SyncTeX command line utility, version 1.5',
    'SyncTeX result begin',
    'Output:/tmp/paper/_main_v2.pdf',
    'Page:2',
    'x:51.8',
    'y:357.3',
    'h:51.8',
    'v:410.2',
    'W:508.4',
    'H:59.8',
    'SyncTeX result end'
  ].join('\n')

  const hit = main.parseSynctexView(sample)
  assert.deepEqual(hit, { page: 2, h: 51.8, v: 410.2, W: 508.4, H: 59.8 })
})

test('parseSynctexEdit normalizes file path and line', () => {
  const sample = [
    'SyncTeX result begin',
    'Output:/tmp/paper/_main_v2.pdf',
    'Input:/tmp/paper/./_main_v2.tex',
    'Line:310',
    'Column:-1',
    'SyncTeX result end'
  ].join('\n')

  const hit = main.parseSynctexEdit(sample, '/tmp')
  assert.deepEqual(hit, {
    filePath: '/tmp/paper/_main_v2.tex',
    relPath: 'paper/_main_v2.tex',
    line: 310
  })
})

test('tex.init and tex.setAutoBuild persist state without refusals', async () => {
  const host = mockHost({
    capabilities: ['workspace:read', 'workspace:write', 'storage:own', 'settings:own'],
    settings: { compiler: 'latexmk', autoBuild: true }
  })
  const worker = await mountWorker(main, { host })

  const init = await worker.request('tex.init')
  assert.equal(init.compiler, 'latexmk')
  assert.equal(init.autoBuild, true)

  const toggled = await worker.request('tex.setAutoBuild', { enabled: false })
  assert.deepEqual(toggled, { enabled: false })
  assert.equal(host.data().storage.autoBuild, false)
  assert.deepEqual(worker.refusals, [])

  await worker.deactivate()
})

import * as fs from 'node:fs/promises'
import * as os from 'node:os'
import * as path from 'node:path'
import { assert, mockHost, mountWorker, test } from 'orca/testing'
import * as main from './worker'

test('reads a Codex proposal wrapped inside a LaTeX row break', () => {
  const begin = 'TEX_EDIT_BEGIN_sample'
  const end = 'TEX_EDIT_END_sample'
  const replacement = [String.raw`A & $91.2 \pm 0.4$ \\`, String.raw`\hline`, String.raw`B & $\mathbf{93.0} \pm 0.3$ \\`].join('\n')
  const payload = JSON.stringify({ replacement, explanation: 'The higher mean is bold.' })
  const wrap = payload.indexOf('\\n') + 1
  assert.deepEqual(main.readSelectionProposal([
    '• ' + begin,
    '  ' + payload.slice(0, wrap),
    '  ' + payload.slice(wrap),
    '  ' + end
  ], begin, end), { replacement, explanation: 'The higher mean is bold.' })
})

test('returns a JSON proposal without unset optional fields', () => {
  const replacement = String.raw`\textbf{Results}`
  assert.deepEqual(main.readSelectionProposal([
    'TEX_EDIT_BEGIN_sample', JSON.stringify({ replacement }), 'TEX_EDIT_END_sample'
  ], 'TEX_EDIT_BEGIN_sample', 'TEX_EDIT_END_sample'), { replacement })
})

test('accepts a contextual explanation without a replacement', () => {
  const explanation = 'The symbol is defined in methods.tex:12.\nThe result follows from that definition.'.repeat(15)
  assert.deepEqual(main.readSelectionProposal([
    'TEX_EDIT_BEGIN_sample', JSON.stringify({ replacement: '', explanation }), 'TEX_EDIT_END_sample'
  ], 'TEX_EDIT_BEGIN_sample', 'TEX_EDIT_END_sample'), { replacement: '', explanation })
})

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
  const workspace = os.tmpdir()
  const paper = path.join(workspace, 'paper')
  const sample = [
    'SyncTeX result begin',
    `Output:${path.join(paper, '_main_v2.pdf')}`,
    `Input:${paper}${path.sep}.${path.sep}_main_v2.tex`,
    'Line:310',
    'Column:-1',
    'SyncTeX result end'
  ].join('\n')

  const hit = main.parseSynctexEdit(sample, workspace)
  assert.deepEqual(hit, {
    filePath: path.join(paper, '_main_v2.tex'),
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

test('file requests enforce workspace containment and compiler allowlisting', async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'orca-tex-test-'))
  const root = path.join(directory, 'paper')
  const outside = path.join(directory, 'paper-other')
  const linked = path.join(root, 'linked')
  const tex = '\\documentclass{article}\n'
  const pdf = Buffer.from('%PDF-1.4\n')
  const host = mockHost({
    settings: { compiler: 'unknown', autoBuild: true },
    results: {
      'workspace.readContext': { workspaceId: 'paper', displayName: 'paper', branch: '', terminals: [] },
      'workspace.list': {
        workspaces: [{ id: 'paper', kind: 'folder', name: 'paper', path: root, branch: null, hostId: 'local' }],
        truncated: false
      }
    }
  })
  try {
    await fs.mkdir(root)
    await fs.mkdir(outside)
    await fs.mkdir(path.join(root, 'directory.pdf'))
    await fs.symlink(outside, linked, process.platform === 'win32' ? 'junction' : 'dir')
    await fs.writeFile(path.join(root, 'main.tex'), tex)
    await fs.writeFile(path.join(root, '-document.tex'), tex)
    await fs.writeFile(path.join(root, '&document.tex'), tex)
    await fs.writeFile(path.join(root, 'preview.pdf'), pdf)
    await fs.writeFile(path.join(outside, 'main.tex'), tex)
    await fs.writeFile(path.join(outside, 'preview.pdf'), pdf)
    if (process.platform !== 'win32') {
      await fs.writeFile(path.join(root, '\\document.tex'), tex)
      await fs.writeFile(path.join(root, 'document\t.tex'), tex)
      await fs.symlink(path.join(outside, 'preview.pdf'), path.join(root, 'main.pdf'))
    }

    const worker = await mountWorker(main, { host })
    try {
      const init = await worker.request('tex.init')
      assert.equal(init.compiler, 'latexmk')
      assert.deepEqual(init.files.map((file) => file.relPath), ['main.tex'])
      assert.equal(init.existingPdf, null)

      const chunk = await worker.request('tex.readPdfChunk', { pdfPath: 'preview.pdf', offset: 1, length: 3 })
      assert.equal(Buffer.from(chunk.chunkBase64, 'base64').toString(), 'PDF')
      const selection = await worker.request('tex.select', { path: 'main.tex' })
      assert.equal(selection.selectedPath, path.join(root, 'main.tex'))
      assert.equal(selection.existingPdf, null)

      for (const pdfPath of ['../paper-other/preview.pdf', 'linked/preview.pdf', 'main.tex', 'directory.pdf']) {
        await assert.rejects(worker.request('tex.readPdfChunk', { pdfPath, offset: 0, length: 16 }))
        assert.deepEqual(await worker.request('tex.openExternalPdf', { pdfPath }), { opened: false })
      }
      for (const texPath of ['../paper-other/main.tex', 'linked/main.tex', '-document.tex', '&document.tex']) {
        await assert.rejects(worker.request('tex.select', { path: texPath }))
        await assert.rejects(worker.request('tex.build', { path: texPath }))
        assert.deepEqual(await worker.request('tex.openDiagnosticSource', {
          filePath: path.resolve(root, texPath), line: 1
        }), { opened: false })
      }
      await assert.rejects(worker.request('tex.build', { path: 'main.tex', compiler: 'unknown' }))
      await assert.rejects(worker.request('tex.build', {
        path: 'main.tex', editorSource: { filePath: 'main.tex', digest: '0'.repeat(64) }
      }), /Save the changes in Orca/)
      assert.deepEqual(await worker.request('tex.synctexInverse', {
        pdfPath: 'linked/preview.pdf', page: 1, x: 12, y: 12, openInOrca: true
      }), { hit: null })
      assert.deepEqual(await worker.request('tex.synctexForward', {
        texPath: 'linked/main.tex', pdfPath: 'preview.pdf', line: 1
      }), { hit: null })
      assert.equal(worker.posts.some(({ event }) => event === 'tex.buildStarted' || event === 'tex.jumpToSource'), false)
    } finally {
      await worker.deactivate()
    }
  } finally {
    await fs.rm(directory, { recursive: true, force: true })
  }
})

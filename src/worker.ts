import { spawn } from 'node:child_process'
import * as fs from 'node:fs'
import * as fsp from 'node:fs/promises'
import * as path from 'node:path'
import type { OrcaWorkerApi } from 'orca/worker'
import type {
  BuildResult,
  DiagnosticItem,
  InitState,
  PdfInfo,
  SynctexForwardHit,
  SynctexInverseHit,
  TexFileEntry
} from './protocol'

const STORAGE_SELECTED_PREFIX = 'selected:'
const STORAGE_AUTOBUILD = 'autoBuild'
const MAX_CHUNK_BYTES = 512 * 1024

const EXTRA_PATHS = ['/Library/TeX/texbin', '/opt/homebrew/bin', '/usr/local/bin']
const SKIP_DIRS = new Set([
  '.git',
  'node_modules',
  '.venv',
  'venv',
  'build',
  'output',
  'dataset',
  'third_party',
  '_archive',
  '_trash',
  '_review',
  '__pycache__',
  'dist',
  '.next',
  '.orca'
])

const WATCH_EXTENSIONS = new Set(['.tex', '.bib', '.sty', '.cls', '.bst'])

function augmentedEnv(): NodeJS.ProcessEnv {
  const current = process.env.PATH || ''
  const parts = current.split(path.delimiter).filter(Boolean)
  for (const extra of EXTRA_PATHS) {
    if (!parts.includes(extra)) parts.unshift(extra)
  }
  return { ...process.env, PATH: parts.join(path.delimiter) }
}

function hasBinary(name: string, env: NodeJS.ProcessEnv): boolean {
  const dirs = (env.PATH || '').split(path.delimiter).filter(Boolean)
  for (const dir of dirs) {
    const candidate = path.join(dir, name)
    try {
      fs.accessSync(candidate, fs.constants.X_OK)
      return true
    } catch {
      // continue
    }
  }
  return false
}

function runCommand(
  cmd: string,
  args: string[],
  options: { cwd?: string; env?: NodeJS.ProcessEnv; timeoutMs?: number } = {}
): Promise<{ code: number | null; stdout: Buffer; stderr: Buffer }> {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, {
      cwd: options.cwd,
      env: options.env ?? augmentedEnv(),
      stdio: ['ignore', 'pipe', 'pipe']
    })
    const outChunks: Buffer[] = []
    const errChunks: Buffer[] = []
    let timedOut = false
    const timer =
      options.timeoutMs && options.timeoutMs > 0
        ? setTimeout(() => {
            timedOut = true
            child.kill('SIGTERM')
          }, options.timeoutMs)
        : null

    child.stdout.on('data', (chunk: Buffer) => outChunks.push(chunk))
    child.stderr.on('data', (chunk: Buffer) => errChunks.push(chunk))
    child.on('error', (err) => {
      if (timer) clearTimeout(timer)
      reject(err)
    })
    child.on('close', (code) => {
      if (timer) clearTimeout(timer)
      if (timedOut) {
        reject(new Error(`Command timed out: ${cmd}`))
        return
      }
      resolve({
        code,
        stdout: Buffer.concat(outChunks),
        stderr: Buffer.concat(errChunks)
      })
    })
  })
}

async function isRootTexFile(absPath: string): Promise<boolean> {
  try {
    const handle = await fsp.open(absPath, 'r')
    try {
      const buf = Buffer.alloc(4096)
      const { bytesRead } = await handle.read(buf, 0, buf.length, 0)
      const head = buf.subarray(0, bytesRead).toString('utf8')
      return /(^|\n)\s*\\documentclass\b/.test(head)
    } finally {
      await handle.close()
    }
  } catch {
    return false
  }
}

export async function scanTexFiles(rootDir: string, maxDepth = 5): Promise<TexFileEntry[]> {
  const results: TexFileEntry[] = []

  async function walk(dir: string, depth: number): Promise<void> {
    if (depth > maxDepth) return
    let entries: fs.Dirent[]
    try {
      entries = await fsp.readdir(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      if (entry.name.startsWith('.') && entry.name !== '.') continue
      const full = path.join(dir, entry.name)
      if (entry.isDirectory()) {
        if (SKIP_DIRS.has(entry.name)) continue
        await walk(full, depth + 1)
      } else if (entry.isFile() && entry.name.toLowerCase().endsWith('.tex')) {
        const relPath = path.relative(rootDir, full).split(path.sep).join('/')
        const isRoot = await isRootTexFile(full)
        results.push({ relPath, absPath: full, isRoot })
      }
    }
  }

  await walk(rootDir, 0)

  results.sort((a, b) => {
    if (a.isRoot !== b.isRoot) return a.isRoot ? -1 : 1
    const score = (p: string): number => {
      const base = path.basename(p).toLowerCase()
      if (base.includes('main_v2') || base === 'main.tex') return 0
      if (base.includes('main')) return 1
      if (base.includes('supple_v2')) return 2
      return 3
    }
    const sa = score(a.relPath)
    const sb = score(b.relPath)
    if (sa !== sb) return sa - sb
    return a.relPath.localeCompare(b.relPath)
  })

  return results
}

export function pdfPathForTex(texPath: string): string {
  const dir = path.dirname(texPath)
  const stem = path.basename(texPath, path.extname(texPath))
  return path.join(dir, `${stem}.pdf`)
}

export function synctexPathForPdf(pdfPath: string): string {
  const dir = path.dirname(pdfPath)
  const stem = path.basename(pdfPath, path.extname(pdfPath))
  return path.join(dir, `${stem}.synctex.gz`)
}

function isWithinDirectory(relativePath: string): boolean {
  return relativePath !== '' && relativePath !== '..' &&
    !relativePath.startsWith('..' + path.sep) && !path.isAbsolute(relativePath)
}

export function parseLatexDiagnostics(logText: string, texPath?: string, workspacePath?: string): DiagnosticItem[] {
  const items: DiagnosticItem[] = []
  const seen = new Set<string>()
  const lines = logText.split(/\r?\n/)

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim()
    if (!line) continue

    const located = line.match(/^"?((?:[A-Z]:)?[^":]+\.(?:tex|sty|cls|bib|bst))"?:(\d+):\s*(.+)$/i)
    const detail = located?.[3] ?? line
    let level: DiagnosticItem['level'] | null = null
    let message = line

    if (detail.startsWith('! ')) {
      level = 'error'
      const next = lines[i + 1]?.trim()
      if (next?.startsWith('l.')) message += ' (' + next + ')'
    } else if (/Undefined control sequence/i.test(detail)) {
      level = 'error'
    } else if (/(?:LaTeX(?: Font)?|Package \S+|Class \S+) Warning:/.test(detail)) {
      level = 'warning'
    } else if (located) {
      level = 'error'
    }
    if (!level || seen.has(message)) continue
    seen.add(message)

    const diagnostic: DiagnosticItem = { level, message }
    if (located && texPath && /\.tex$/i.test(located[1])) {
      const filePath = path.resolve(path.dirname(texPath), located[1])
      const sourceLine = Number(located[2])
      if (Number.isSafeInteger(sourceLine) && sourceLine > 0 &&
          (!workspacePath || isWithinDirectory(path.relative(workspacePath, filePath)))) {
        diagnostic.location = { filePath, line: sourceLine }
      }
    }
    items.push(diagnostic)
    if (items.length >= 40) break
  }
  return items
}

export function parseSynctexView(output: string): SynctexForwardHit | null {
  const beginIdx = output.indexOf('SyncTeX result begin')
  if (beginIdx === -1) return null
  const section = output.slice(beginIdx)
  const blocks = section.split(/Output:/).slice(1)

  for (const block of blocks) {
    const pageM = block.match(/^Page:(\d+)/m)
    const hM = block.match(/^h:([-+]?[\d.]+)/m)
    const vM = block.match(/^v:([-+]?[\d.]+)/m)
    const WM = block.match(/^W:([-+]?[\d.]+)/m)
    const HM = block.match(/^H:([-+]?[\d.]+)/m)
    if (!pageM || !hM || !vM) continue
    const page = parseInt(pageM[1], 10)
    const h = parseFloat(hM[1])
    const v = parseFloat(vM[1])
    const W = WM ? Math.max(0, parseFloat(WM[1])) : 0
    const H = HM ? Math.max(0, parseFloat(HM[1])) : 0
    if (page >= 1 && Number.isFinite(h) && Number.isFinite(v) && (W > 0 || H > 0)) {
      return { page, h, v, W, H }
    }
  }
  return null
}

export function parseSynctexEdit(
  output: string,
  workspacePath: string | null
): SynctexInverseHit | null {
  const beginIdx = output.indexOf('SyncTeX result begin')
  if (beginIdx === -1) return null
  const section = output.slice(beginIdx)
  const inputM = section.match(/^Input:(.+)$/m)
  const lineM = section.match(/^Line:(\d+)/m)
  if (!inputM || !lineM) return null

  const rawInput = inputM[1].trim()
  const filePath = path.resolve(rawInput)
  const line = Math.max(1, parseInt(lineM[1], 10))
  const relPath = workspacePath
    ? path.relative(workspacePath, filePath).split(path.sep).join('/')
    : path.basename(filePath)
  return { filePath, relPath, line }
}

export async function inspectPdf(pdfPath: string): Promise<PdfInfo | null> {
  let stat: fs.Stats
  try {
    stat = await fsp.stat(pdfPath)
  } catch {
    return null
  }

  let pages = 1
  let widthPts = 612
  let heightPts = 792

  try {
    const res = await runCommand('pdfinfo', [pdfPath], { timeoutMs: 10_000 })
    const text = res.stdout.toString('utf8')
    const pagesMatch = text.match(/^Pages:\s+(\d+)/m)
    if (pagesMatch) pages = Math.max(1, parseInt(pagesMatch[1], 10))
    const sizeMatch = text.match(/^Page size:\s+([\d.]+)\s+x\s+([\d.]+)/m)
    if (sizeMatch) {
      widthPts = parseFloat(sizeMatch[1]) || 612
      heightPts = parseFloat(sizeMatch[2]) || 792
    }
  } catch {
    // pdfinfo unavailable; fall back to defaults
  }

  let hasSynctex = false
  try {
    await fsp.access(synctexPathForPdf(pdfPath))
    hasSynctex = true
  } catch {
    hasSynctex = false
  }

  return {
    pdfPath,
    pages,
    widthPts,
    heightPts,
    mtimeMs: stat.mtimeMs,
    sizeBytes: stat.size,
    hasSynctex
  }
}

export default function activate(orca: OrcaWorkerApi): void {
  const env = augmentedEnv()

  let activeWorkspaceId: string | null = null
  let activeWorkspacePath: string | null = null
  let activeWorkspaceName: string | null = null
  let selectedTexPath: string | null = null
  let lastBuild: BuildResult | null = null
  let pendingDiagnosticJump: { hit: SynctexInverseHit; workspaceId: string; expiresAt: number } | null = null
  let watcher: fs.FSWatcher | null = null
  let watchTimer: NodeJS.Timeout | null = null
  let buildingPath: string | null = null
  let pendingRebuild = false

  async function resolveWorkspace(): Promise<{
    id: string | null
    name: string | null
    rootPath: string | null
  }> {
    try {
      const [ctx, listRes] = await Promise.all([
        orca.host.call('workspace.readContext', undefined),
        orca.host.call('workspace.list', undefined)
      ])
      if (!ctx || !listRes?.workspaces?.length) {
        return { id: ctx?.workspaceId ?? null, name: ctx?.displayName ?? null, rootPath: null }
      }
      const byId = ctx.workspaceId
        ? listRes.workspaces.find((w) => w.id === ctx.workspaceId)
        : undefined
      const byMatch =
        byId ??
        listRes.workspaces.find(
          (w) => w.name === ctx.displayName && (!ctx.branch || w.branch === ctx.branch)
        ) ??
        listRes.workspaces[0]

      if (!byMatch) return { id: ctx.workspaceId ?? null, name: ctx.displayName, rootPath: null }
      return {
        id: byMatch.id,
        name: byMatch.name || ctx.displayName,
        rootPath: byMatch.path
      }
    } catch (err) {
      orca.log(`resolveWorkspace failed: ${String(err)}`)
      return { id: null, name: null, rootPath: null }
    }
  }

  async function getSettings(): Promise<{ compiler: string; autoBuild: boolean }> {
    const raw = await orca.settings.get()
    const storedAuto = await orca.storage.get(STORAGE_AUTOBUILD)
    const compiler = typeof raw.compiler === 'string' ? raw.compiler : 'latexmk'
    const autoBuild =
      typeof storedAuto === 'boolean'
        ? storedAuto
        : typeof raw.autoBuild === 'boolean'
          ? raw.autoBuild
          : true
    return { compiler, autoBuild }
  }

  function stopWatcher(): void {
    if (watchTimer) {
      clearTimeout(watchTimer)
      watchTimer = null
    }
    if (watcher) {
      try {
        watcher.close()
      } catch {
        // ignore
      }
      watcher = null
    }
  }

  function scheduleBuild(targetPath: string, trigger: 'watch' | 'save', delayMs: number): void {
    if (watchTimer) clearTimeout(watchTimer)
    watchTimer = setTimeout(() => {
      watchTimer = null
      void runBuild(targetPath, undefined, trigger)
    }, delayMs)
  }

  async function updateWatcher(): Promise<void> {
    stopWatcher()
    const { autoBuild } = await getSettings()
    if (!autoBuild || !selectedTexPath) return

    const watchDir = path.dirname(selectedTexPath)
    const targetPath = selectedTexPath
    try {
      watcher = fs.watch(watchDir, { recursive: true }, (_eventType, filename) => {
        if (!filename) return
        const ext = path.extname(filename).toLowerCase()
        if (!WATCH_EXTENSIONS.has(ext)) return
        scheduleBuild(targetPath, 'watch', 450)
      })
    } catch (err) {
      orca.log(`fs.watch failed on ${watchDir}: ${String(err)}`)
    }
  }

  async function runBuild(
    texPath: string,
    compilerOverride?: string,
    trigger: 'manual' | 'watch' | 'save' = 'manual'
  ): Promise<BuildResult> {
    if (buildingPath === texPath) {
      if (trigger !== 'manual') pendingRebuild = true
      return (
        lastBuild ?? {
          ok: false,
          texPath,
          compiler: compilerOverride || 'latexmk',
          durationMs: 0,
          exitCode: null,
          pdf: null,
          diagnostics: [{ level: 'warning', message: 'Build already in progress.' }],
          logTail: '',
          builtAt: Date.now()
        }
      )
    }

    buildingPath = texPath
    pendingRebuild = false
    const buildWorkspacePath = activeWorkspacePath ?? undefined
    const settings = await getSettings()
    const compiler = compilerOverride || settings.compiler || 'latexmk'
    const texDir = path.dirname(texPath)
    const texBase = path.basename(texPath)
    const pdfPath = pdfPathForTex(texPath)

    // Force latexmk once if .synctex.gz doesn't exist yet so SyncTeX always works
    let needsSynctexForce = false
    try {
      await fsp.access(synctexPathForPdf(pdfPath))
    } catch {
      needsSynctexForce = true
    }

    orca.panels.post('tex.buildStarted', { path: texPath, trigger })

    const start = Date.now()
    let exitCode: number | null = null
    let combinedLog = ''

    try {
      const args =
        compiler === 'latexmk'
          ? [
              '-cd',
              '-pdf',
              '-synctex=1',
              '-interaction=nonstopmode',
              '-file-line-error',
              ...(needsSynctexForce ? ['-g'] : []),
              texBase
            ]
          : ['-synctex=1', '-interaction=nonstopmode', '-file-line-error', texBase]

      const res = await runCommand(compiler, args, {
        cwd: texDir,
        env,
        timeoutMs: 180_000
      })
      exitCode = res.code
      combinedLog = `${res.stdout.toString('utf8')}\n${res.stderr.toString('utf8')}`
    } catch (err) {
      combinedLog = `Failed to run ${compiler}: ${err instanceof Error ? err.message : String(err)}`
      exitCode = -1
    } finally {
      buildingPath = null
    }

    const durationMs = Date.now() - start
    const pdf = await inspectPdf(pdfPath)
    const diagnostics = parseLatexDiagnostics(combinedLog, texPath, buildWorkspacePath)
    const ok = exitCode === 0 && pdf !== null
    const logTail = combinedLog.length > 24_000 ? combinedLog.slice(-24_000) : combinedLog

    const result: BuildResult = {
      ok,
      texPath,
      compiler,
      durationMs,
      exitCode,
      pdf,
      diagnostics,
      logTail,
      builtAt: Date.now()
    }

    lastBuild = result
    orca.panels.post('tex.buildFinished', result)

    if (pendingRebuild) {
      pendingRebuild = false
      void runBuild(texPath, compilerOverride, 'watch')
    }

    return result
  }

  async function pickInitialSelection(
    workspacePath: string | null,
    files: TexFileEntry[]
  ): Promise<string | null> {
    if (!files.length) return null
    if (workspacePath) {
      const saved = await orca.storage.get(`${STORAGE_SELECTED_PREFIX}${workspacePath}`)
      if (typeof saved === 'string' && files.some((f) => f.absPath === saved)) {
        return saved
      }
    }
    return files[0].absPath
  }

  async function ensureInitialized(): Promise<TexFileEntry[]> {
    const ws = await resolveWorkspace()
    activeWorkspaceId = ws.id
    activeWorkspaceName = ws.name
    activeWorkspacePath = ws.rootPath
    const files = ws.rootPath ? await scanTexFiles(ws.rootPath) : []
    if (!selectedTexPath || !files.some((f) => f.absPath === selectedTexPath)) {
      selectedTexPath = await pickInitialSelection(ws.rootPath, files)
    }
    await updateWatcher()
    return files
  }

  // Restore workspace & file watcher immediately on worker startup (even after reload)
  void ensureInitialized()

  // --- Panel & Editor Request Handlers ---

  orca.panels.handle('tex.init', async (): Promise<InitState> => {
    const files = await ensureInitialized()
    const settings = await getSettings()
    const existingPdf = selectedTexPath ? await inspectPdf(pdfPathForTex(selectedTexPath)) : null

    return {
      workspaceName: activeWorkspaceName,
      workspacePath: activeWorkspacePath,
      files,
      selectedPath: selectedTexPath,
      autoBuild: settings.autoBuild,
      compiler: settings.compiler,
      lastBuild: lastBuild && lastBuild.texPath === selectedTexPath ? lastBuild : null,
      existingPdf,
      tools: {
        latexmk: hasBinary('latexmk', env),
        synctex: hasBinary('synctex', env)
      }
    }
  })

  orca.panels.handle('tex.scan', async () => {
    const ws = await resolveWorkspace()
    activeWorkspaceId = ws.id
    activeWorkspaceName = ws.name
    activeWorkspacePath = ws.rootPath
    const files = ws.rootPath ? await scanTexFiles(ws.rootPath) : []
    return { workspaceName: activeWorkspaceName, workspacePath: activeWorkspacePath, files }
  })

  orca.panels.handle('tex.select', async ({ path: texPath }) => {
    selectedTexPath = texPath
    if (activeWorkspacePath) {
      await orca.storage.set(`${STORAGE_SELECTED_PREFIX}${activeWorkspacePath}`, texPath)
    }
    await updateWatcher()
    const existingPdf = await inspectPdf(pdfPathForTex(texPath))
    return { selectedPath: texPath, existingPdf }
  })

  orca.panels.handle('tex.build', async ({ path: texPath, compiler }) => {
    selectedTexPath = texPath
    await updateWatcher()
    return runBuild(texPath, compiler, 'manual')
  })

  orca.panels.handle('tex.readPdfChunk', async ({ pdfPath, offset, length }) => {
    const stat = await fsp.stat(pdfPath)
    const safeOffset = Math.max(0, Math.min(offset, stat.size))
    const safeLen = Math.max(0, Math.min(length, MAX_CHUNK_BYTES, stat.size - safeOffset))
    const buf = Buffer.alloc(safeLen)
    if (safeLen > 0) {
      const handle = await fsp.open(pdfPath, 'r')
      try {
        await handle.read(buf, 0, safeLen, safeOffset)
      } finally {
        await handle.close()
      }
    }
    return {
      chunkBase64: buf.toString('base64'),
      totalBytes: stat.size,
      mtimeMs: stat.mtimeMs,
      offset: safeOffset
    }
  })

  orca.panels.handle('tex.synctexForward', async ({ texPath, line, column, pdfPath }) => {
    const col = typeof column === 'number' ? Math.max(0, column) : 0
    try {
      const res = await runCommand(
        'synctex',
        ['view', '-i', `${Math.max(1, line)}:${col}:${texPath}`, '-o', pdfPath],
        { env, timeoutMs: 5_000 }
      )
      const hit = parseSynctexView(res.stdout.toString('utf8'))
      return { hit }
    } catch (err) {
      orca.log(`synctex view failed: ${String(err)}`)
      return { hit: null }
    }
  })

  orca.panels.handle('tex.synctexInverse', async ({ pdfPath, page, x, y, openInOrca }) => {
    try {
      const res = await runCommand(
        'synctex',
        ['edit', '-o', `${page}:${x.toFixed(2)}:${y.toFixed(2)}:${pdfPath}`],
        { env, timeoutMs: 5_000 }
      )
      const hit = parseSynctexEdit(res.stdout.toString('utf8'), activeWorkspacePath)
      if (hit) {
        orca.panels.post('tex.jumpToSource', hit)
        if (openInOrca && activeWorkspaceId) {
          try {
            await orca.host.call('editor.open', {
              workspaceId: activeWorkspaceId,
              path: hit.relPath
            })
          } catch (err) {
            orca.log(`editor.open failed: ${String(err)}`)
          }
        }
      }
      return { hit }
    } catch (err) {
      orca.log(`synctex edit failed: ${String(err)}`)
      return { hit: null }
    }
  })

  orca.panels.handle('tex.openDiagnosticSource', async ({ filePath, line }) => {
    const workspacePath = activeWorkspacePath
    const workspaceId = activeWorkspaceId
    if (!workspacePath || !workspaceId || !path.isAbsolute(filePath) || !/\.tex$/i.test(filePath) ||
        !Number.isSafeInteger(line) || line < 1) return { opened: false }

    const relPath = path.relative(workspacePath, filePath)
    if (!isWithinDirectory(relPath)) return { opened: false }

    const hit = { filePath, line, relPath: relPath.split(path.sep).join('/') }
    const jump = { hit, workspaceId, expiresAt: Date.now() + 15_000 }
    try {
      const [root, target, stat] = await Promise.all([
        fsp.realpath(workspacePath), fsp.realpath(filePath), fsp.stat(filePath)
      ])
      if (!stat.isFile() || !isWithinDirectory(path.relative(root, target)) ||
          workspaceId !== activeWorkspaceId) return { opened: false }

      // The custom editor may load either before or after editor.open settles.
      pendingDiagnosticJump = jump
      await orca.host.call('editor.open', { workspaceId, path: hit.relPath })
      if (pendingDiagnosticJump === jump) orca.panels.post('tex.jumpToSource', { ...hit, diagnostic: true })
      return { opened: true }
    } catch (err) {
      if (pendingDiagnosticJump === jump) pendingDiagnosticJump = null
      orca.log('Could not open build diagnostic source: ' + String(err))
      return { opened: false }
    }
  })

  orca.panels.handle('tex.takeDiagnosticJump', async ({ filePath }) => {
    const jump = pendingDiagnosticJump
    if (!jump || jump.expiresAt < Date.now() || jump.workspaceId !== activeWorkspaceId ||
        path.relative(jump.hit.filePath, filePath) !== '') return { line: null }
    pendingDiagnosticJump = null
    return { line: jump.hit.line }
  })

  orca.panels.handle('tex.setAutoBuild', async ({ enabled }) => {
    await orca.storage.set(STORAGE_AUTOBUILD, enabled)
    await updateWatcher()
    return { enabled }
  })

  orca.panels.handle('tex.openExternalPdf', async ({ pdfPath }) => {
    if (!pdfPath.toLowerCase().endsWith('.pdf')) return { opened: false }
    try {
      await fsp.access(pdfPath)
      if (process.platform === 'win32') {
        await runCommand('cmd', ['/c', 'start', '', pdfPath], { env, timeoutMs: 5_000 })
      } else {
        const cmd = process.platform === 'darwin' ? 'open' : 'xdg-open'
        await runCommand(cmd, [pdfPath], { env, timeoutMs: 5_000 })
      }
      return { opened: true }
    } catch {
      return { opened: false }
    }
  })

  orca.panels.handle('tex.identifyFile', async ({ head, length }) => {
    const files = await ensureInitialized()
    const jump = pendingDiagnosticJump
    let candidates = files
    if (jump && jump.workspaceId === activeWorkspaceId && jump.expiresAt >= Date.now()) {
      const requested = files.find((file) => path.relative(file.absPath, jump.hit.filePath) === '') ?? {
        absPath: jump.hit.filePath,
        relPath: jump.hit.relPath,
        isRoot: await isRootTexFile(jump.hit.filePath)
      }
      candidates = [requested, ...files.filter((file) => file !== requested)]
    }
    let matched: TexFileEntry | null = null
    for (const f of candidates) {
      try {
        const content = await fsp.readFile(f.absPath, 'utf8')
        if (content.startsWith(head) && Math.abs(content.length - length) < 64) {
          matched = f
          break
        }
      } catch {
        // continue
      }
    }
    if (!matched && head.length >= 24) {
      for (const f of candidates) {
        try {
          const content = await fsp.readFile(f.absPath, 'utf8')
          if (content.startsWith(head)) {
            matched = f
            break
          }
        } catch {
          // continue
        }
      }
    }
    const rootPath = matched?.isRoot
      ? matched.absPath
      : selectedTexPath ?? files.find((f) => f.isRoot)?.absPath ?? files[0]?.absPath ?? null
    return {
      filePath: matched?.absPath ?? null,
      rootPath
    }
  })

  // --- Hook: Rebuild immediately whenever a .tex / .bib file is saved in Orca ---
  orca.hooks.on('editor.save.before', async (event, next) => {
    const ext = path.extname(event.path || '').toLowerCase()
    if (WATCH_EXTENSIONS.has(ext)) {
      const { autoBuild } = await getSettings()
      if (autoBuild) {
        const target = selectedTexPath
        if (target) {
          // Wait briefly for Orca to finish writing the saved file to disk
          scheduleBuild(target, 'save', 250)
        } else if (activeWorkspacePath) {
          const absSaved = path.isAbsolute(event.path)
            ? event.path
            : path.join(activeWorkspacePath, event.path)
          if (await isRootTexFile(absSaved)) {
            selectedTexPath = absSaved
            scheduleBuild(absSaved, 'save', 250)
          }
        }
      }
    }
    return next(event)
  })

  // --- Workspace Change Event ---
  orca.events.on('workspace.changed', async () => {
    const ws = await resolveWorkspace()
    if (ws.rootPath === activeWorkspacePath) return
    activeWorkspaceId = ws.id
    activeWorkspaceName = ws.name
    activeWorkspacePath = ws.rootPath
    const files = ws.rootPath ? await scanTexFiles(ws.rootPath) : []
    selectedTexPath = await pickInitialSelection(ws.rootPath, files)
    const existingPdf = selectedTexPath ? await inspectPdf(pdfPathForTex(selectedTexPath)) : null
    await updateWatcher()
    orca.panels.post('tex.workspaceChanged', {
      workspaceName: activeWorkspaceName,
      workspacePath: activeWorkspacePath,
      files,
      selectedPath: selectedTexPath,
      existingPdf
    })
  })
}

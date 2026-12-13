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
const MAX_COMMAND_OUTPUT_BYTES = 256 * 1024
const COMPILERS = new Set(['latexmk', 'pdflatex', 'xelatex', 'lualatex'])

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

const SAVE_EXTENSIONS = new Set(['.tex', '.bib', '.sty', '.cls', '.bst'])

type DiagnosticJump = { hit: SynctexInverseHit; workspaceId: string; expiresAt: number }

type WorkspaceLocation = {
  id: string | null
  name: string | null
  rootPath: string | null
}

function augmentedEnv(): NodeJS.ProcessEnv {
  const env = { ...process.env }
  const pathKey = process.platform === 'win32'
    ? Object.keys(env).find((key) => key.toUpperCase() === 'PATH') ?? 'PATH'
    : 'PATH'
  const parts = (env[pathKey] ?? '').split(path.delimiter).filter((dir) => path.isAbsolute(dir))
  delete env[pathKey]
  if (process.platform === 'win32') {
    env.NoDefaultCurrentDirectoryInExePath = '1'
  } else {
    for (const extra of EXTRA_PATHS) {
      if (!parts.includes(extra)) parts.push(extra)
    }
  }
  return { ...env, PATH: parts.join(path.delimiter) }
}

function findBinary(name: string, env: NodeJS.ProcessEnv): string | undefined {
  const executable = process.platform === 'win32' ? `${name}.exe` : name
  const dirs = (env.PATH || '').split(path.delimiter).filter(Boolean)
  for (const dir of dirs) {
    const candidate = path.join(dir, executable)
    try {
      fs.accessSync(candidate, fs.constants.X_OK)
      if (fs.statSync(candidate).isFile()) return candidate
    } catch {
      // continue
    }
  }
}

function captureOutput(stream: NodeJS.ReadableStream): () => Buffer {
  let chunks: Buffer[] = []
  let size = 0
  stream.on('data', (chunk: Buffer) => {
    chunks.push(chunk)
    size += chunk.length
    if (size > 2 * MAX_COMMAND_OUTPUT_BYTES) {
      chunks = [Buffer.concat(chunks, size).subarray(-MAX_COMMAND_OUTPUT_BYTES)]
      size = MAX_COMMAND_OUTPUT_BYTES
    }
  })
  return () => Buffer.concat(chunks, size).subarray(-MAX_COMMAND_OUTPUT_BYTES)
}

function runCommand(
  cmd: string,
  args: string[],
  options: { cwd?: string; env?: NodeJS.ProcessEnv; timeoutMs?: number } = {}
): Promise<{ code: number | null; stdout: Buffer; stderr: Buffer }> {
  return new Promise((resolve, reject) => {
    const env = options.env ?? augmentedEnv()
    // Resolve before spawning so a workspace working directory cannot supply the executable.
    const executable = path.isAbsolute(cmd) ? cmd : findBinary(cmd, env)
    if (!executable) {
      reject(new Error(`Executable not found on PATH: ${cmd}`))
      return
    }
    const child = spawn(executable, args, {
      cwd: options.cwd,
      env,
      shell: false,
      stdio: ['ignore', 'pipe', 'pipe']
    })
    const stdout = captureOutput(child.stdout)
    const stderr = captureOutput(child.stderr)
    let killTimer: NodeJS.Timeout | undefined
    const timeoutError = new Error(`Command timed out: ${cmd}`)
    const timer =
      options.timeoutMs && options.timeoutMs > 0
        ? setTimeout(() => {
            child.kill('SIGTERM')
            killTimer = setTimeout(() => {
              child.kill('SIGKILL')
              child.stdout.destroy()
              child.stderr.destroy()
              reject(timeoutError)
            }, 1_000)
          }, options.timeoutMs)
        : undefined

    child.on('error', (err) => {
      if (killTimer) return
      clearTimeout(timer)
      reject(err)
    })
    child.on('close', (code) => {
      clearTimeout(timer)
      if (killTimer) {
        clearTimeout(killTimer)
        reject(timeoutError)
        return
      }
      resolve({ code, stdout: stdout(), stderr: stderr() })
    })
  })
}

function isSafeTexBasename(basename: string): boolean {
  return !/^[\\&-]|\p{Cc}/u.test(basename)
}

async function requireWorkspaceFile(workspacePath: string, target: string, extension: string) {
  const requestedPath = path.resolve(workspacePath, target)
  const hasExpectedName = (filename: string) =>
    filename.toLowerCase().endsWith(extension) &&
    (process.platform !== 'win32' || !filename.slice(path.parse(filename).root.length).includes(':')) &&
    (extension !== '.tex' || isSafeTexBasename(path.basename(filename)))

  if (!hasExpectedName(requestedPath)) throw new Error(`Invalid ${extension} filename.`)

  const [root, canonicalPath] = await Promise.all([
    fsp.realpath(workspacePath),
    fsp.realpath(requestedPath)
  ])
  const relativePath = path.relative(root, canonicalPath)
  if (!isWithinDirectory(relativePath)) {
    throw new Error('File is outside the active workspace.')
  }
  if (!hasExpectedName(canonicalPath)) throw new Error(`Invalid ${extension} filename.`)

  const stat = await fsp.stat(canonicalPath)
  if (!stat.isFile()) throw new Error(`Expected a regular ${extension} file.`)
  return { path: canonicalPath, rootPath: root, relativePath, stat }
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
      } else if (entry.isFile() && entry.name.toLowerCase().endsWith('.tex') && isSafeTexBasename(entry.name)) {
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
  workspacePath: string | null,
  baseDir = process.cwd()
): SynctexInverseHit | null {
  const beginIdx = output.indexOf('SyncTeX result begin')
  if (beginIdx === -1) return null
  const section = output.slice(beginIdx)
  const inputM = section.match(/^Input:(.+)$/m)
  const lineM = section.match(/^Line:(\d+)/m)
  if (!inputM || !lineM) return null

  const rawInput = inputM[1].trim()
  if (!rawInput) return null
  const filePath = path.resolve(baseDir, rawInput)
  const line = Math.max(1, parseInt(lineM[1], 10))
  const relPath = workspacePath
    ? path.relative(workspacePath, filePath).split(path.sep).join('/')
    : path.basename(filePath)
  return { filePath, relPath, line }
}

async function hasWorkspaceSynctex(workspacePath: string, pdfPath: string): Promise<boolean> {
  const compressed = synctexPathForPdf(pdfPath)
  let found = false
  // SyncTeX can choose either sidecar when both are present.
  for (const sidecar of [compressed, compressed.slice(0, -3)]) {
    try {
      await fsp.lstat(sidecar)
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') continue
      throw err
    }
    await requireWorkspaceFile(workspacePath, sidecar, sidecar.endsWith('.gz') ? '.synctex.gz' : '.synctex')
    found = true
  }
  return found
}

async function inspectPdf(workspacePath: string, candidate: string): Promise<PdfInfo | null> {
  const pdf = await requireWorkspaceFile(workspacePath, candidate, '.pdf').catch(() => null)
  if (!pdf) return null
  const { path: pdfPath, stat } = pdf

  let pages = 1
  let widthPts = 612
  let heightPts = 792

  try {
    const res = await runCommand('pdfinfo', ['--', pdfPath], { timeoutMs: 10_000 })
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

  return {
    pdfPath,
    pages,
    widthPts,
    heightPts,
    mtimeMs: stat.mtimeMs,
    sizeBytes: stat.size,
    hasSynctex: await hasWorkspaceSynctex(workspacePath, pdfPath).catch(() => false)
  }
}

let disposeWorker: (() => void) | undefined

export function deactivate(): void {
  disposeWorker?.()
  disposeWorker = undefined
}

export default async function activate(orca: OrcaWorkerApi): Promise<void> {
  const env = augmentedEnv()
  const synctexEnv = { ...env }
  for (const key of Object.keys(synctexEnv)) {
    if (['SYNCTEX_EDITOR', 'SYNCTEX_VIEWER'].includes(key.toUpperCase())) delete synctexEnv[key]
  }

  let activeWorkspaceId: string | null = null
  let activeWorkspacePath: string | null = null
  let activeWorkspaceName: string | null = null
  let selectedTexPath: string | null = null
  let lastBuild: BuildResult | null = null
  let pendingDiagnosticJump: DiagnosticJump | null = null
  let saveTimer: NodeJS.Timeout | undefined
  let building = false
  let pendingSaveBuild: string | null = null
  let stopped = false

  disposeWorker = () => {
    stopped = true
    cancelScheduledBuild()
    pendingDiagnosticJump = null
  }

  async function resolveWorkspace(): Promise<WorkspaceLocation> {
    try {
      const [ctx, listRes] = await Promise.all([
        orca.host.call('workspace.readContext', undefined),
        orca.host.call('workspace.list', undefined)
      ])
      if (!ctx || !listRes?.workspaces?.length) {
        return { id: ctx?.workspaceId ?? null, name: ctx?.displayName ?? null, rootPath: null }
      }
      const matches = listRes.workspaces.filter((workspace) => ctx.workspaceId
        ? workspace.id === ctx.workspaceId
        : workspace.name === ctx.displayName && (!ctx.branch || workspace.branch === ctx.branch)
      )
      const workspace = matches.length === 1 ? matches[0] : undefined
      const remote = workspace?.hostId && workspace.hostId !== 'local'
      if (!workspace || remote || !path.isAbsolute(workspace.path)) {
        return { id: ctx.workspaceId ?? null, name: ctx.displayName, rootPath: null }
      }
      return {
        id: workspace.id,
        name: workspace.name || ctx.displayName,
        rootPath: workspace.path
      }
    } catch (err) {
      orca.log(`resolveWorkspace failed: ${String(err)}`)
      return { id: null, name: null, rootPath: null }
    }
  }

  async function getSettings(): Promise<{ compiler: string; autoBuild: boolean }> {
    const raw = await orca.settings.get()
    const storedAuto = await orca.storage.get(STORAGE_AUTOBUILD)
    const compiler = typeof raw.compiler === 'string' && COMPILERS.has(raw.compiler)
      ? raw.compiler
      : 'latexmk'
    const autoBuild =
      typeof storedAuto === 'boolean'
        ? storedAuto
        : typeof raw.autoBuild === 'boolean'
          ? raw.autoBuild
          : true
    return { compiler, autoBuild }
  }

  function cancelScheduledBuild(): void {
    clearTimeout(saveTimer)
    saveTimer = undefined
    pendingSaveBuild = null
  }

  function requireActiveWorkspace(): string {
    if (stopped || !activeWorkspacePath) throw new Error('No active workspace.')
    return activeWorkspacePath
  }

  function checkWorkspace(workspacePath: string, workspaceId: string | null): void {
    if (stopped || workspacePath !== activeWorkspacePath || workspaceId !== activeWorkspaceId) {
      throw new Error('The active workspace changed.')
    }
  }

  async function runBuild(
    texPath: string,
    compilerOverride?: string,
    trigger: 'manual' | 'save' = 'manual'
  ): Promise<BuildResult> {
    const workspacePath = requireActiveWorkspace()
    const workspaceId = activeWorkspaceId
    const settings = await getSettings()
    const compiler = compilerOverride === undefined ? settings.compiler : compilerOverride
    if (!COMPILERS.has(compiler)) throw new Error('Unsupported LaTeX compiler.')
    if (trigger === 'save' && !settings.autoBuild) throw new Error('Auto-build is disabled.')

    const tex = await requireWorkspaceFile(workspacePath, texPath, '.tex')
    const selectedPath = path.join(workspacePath, tex.relativePath)
    const texDir = path.dirname(tex.path)
    const texBase = path.basename(tex.path)
    const pdfPath = pdfPathForTex(tex.path)
    // latexmk constructs a shell command for its child processes using the basename.
    const unsafeForLatexmk = /["`$%\\]/.test(texBase) || (process.platform === 'win32' && /[!^]/.test(texBase))
    if (compiler === 'latexmk' && unsafeForLatexmk) {
      throw new Error('Unsupported characters in the latexmk input filename.')
    }

    const force = compiler === 'latexmk' && !(await hasWorkspaceSynctex(workspacePath, pdfPath))
    checkWorkspace(workspacePath, workspaceId)
    if (building) {
      if (trigger === 'save') pendingSaveBuild = selectedPath
      const message = 'Build already in progress.'
      return {
        ok: false,
        texPath: selectedPath,
        compiler,
        durationMs: 0,
        exitCode: null,
        pdf: null,
        diagnostics: [{ level: 'warning', message }],
        logTail: message,
        builtAt: Date.now()
      }
    }

    if (trigger === 'manual' || !selectedTexPath) selectedTexPath = selectedPath
    building = true
    const start = Date.now()
    try {
      orca.panels.post('tex.buildStarted', { path: selectedPath, trigger })
      const args = [
        ...(compiler === 'latexmk' ? ['-norc', '-pdf', ...(force ? ['-g'] : [])] : []),
        '-no-shell-escape',
        '-no-parse-first-line',
        '-synctex=1',
        '-interaction=nonstopmode',
        '-file-line-error',
        // latexmk does not support --. Prefix the filename for every compiler.
        `./${texBase}`
      ]

      let exitCode: number | null = -1
      let combinedLog: string
      try {
        const res = await runCommand(compiler, args, { cwd: texDir, env, timeoutMs: 180_000 })
        exitCode = res.code
        combinedLog = `${res.stdout.toString('utf8')}\n${res.stderr.toString('utf8')}`
      } catch (err) {
        combinedLog = `Failed to run ${compiler}: ${err instanceof Error ? err.message : String(err)}`
      }

      checkWorkspace(workspacePath, workspaceId)
      const pdf = await inspectPdf(workspacePath, pdfPath)
      checkWorkspace(workspacePath, workspaceId)
      const diagnostics = parseLatexDiagnostics(combinedLog, tex.path, tex.rootPath)
      for (const { location } of diagnostics) {
        if (location) location.filePath = path.join(workspacePath, path.relative(tex.rootPath, location.filePath))
      }
      const result: BuildResult = {
        ok: exitCode === 0 && pdf !== null,
        texPath: selectedPath,
        compiler,
        durationMs: Date.now() - start,
        exitCode,
        pdf,
        diagnostics,
        logTail: combinedLog.slice(-24_000),
        builtAt: Date.now()
      }
      lastBuild = result
      orca.panels.post('tex.buildFinished', result)
      return result
    } finally {
      building = false
      if (pendingSaveBuild) {
        const target = pendingSaveBuild
        pendingSaveBuild = null
        void runBuild(target, undefined, 'save').catch((err) => orca.log(`Save build skipped: ${String(err)}`))
      }
    }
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

  async function ensureInitialized(workspace?: WorkspaceLocation): Promise<TexFileEntry[]> {
    const ws = workspace ?? await resolveWorkspace()
    if (stopped) return []
    if (activeWorkspaceId !== ws.id || activeWorkspacePath !== ws.rootPath) {
      cancelScheduledBuild()
      selectedTexPath = null
      lastBuild = null
      pendingDiagnosticJump = null
    }
    activeWorkspaceId = ws.id
    activeWorkspaceName = ws.name
    activeWorkspacePath = ws.rootPath
    const files = ws.rootPath ? await scanTexFiles(ws.rootPath) : []
    if (!selectedTexPath || !files.some((f) => f.absPath === selectedTexPath)) {
      const initialPath = await pickInitialSelection(ws.rootPath, files)
      if (!stopped && activeWorkspaceId === ws.id && activeWorkspacePath === ws.rootPath) {
        selectedTexPath = initialPath
      }
    }
    return files
  }

  async function inspectSelectedPdf(): Promise<PdfInfo | null> {
    const workspacePath = activeWorkspacePath
    const workspaceId = activeWorkspaceId
    if (!workspacePath || !selectedTexPath) return null
    const tex = await requireWorkspaceFile(workspacePath, selectedTexPath, '.tex').catch(() => null)
    if (!tex) return null
    checkWorkspace(workspacePath, workspaceId)
    const pdf = await inspectPdf(workspacePath, pdfPathForTex(tex.path))
    checkWorkspace(workspacePath, workspaceId)
    return pdf
  }

  // --- Panel & Editor Request Handlers ---

  orca.panels.handle('tex.init', async (): Promise<InitState> => {
    const files = await ensureInitialized()
    const settings = await getSettings()
    const existingPdf = await inspectSelectedPdf()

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
        latexmk: Boolean(findBinary('latexmk', env)),
        synctex: Boolean(findBinary('synctex', env))
      }
    }
  })

  orca.panels.handle('tex.scan', async () => {
    const files = await ensureInitialized()
    return { workspaceName: activeWorkspaceName, workspacePath: activeWorkspacePath, files }
  })

  orca.panels.handle('tex.select', async ({ path: texPath }) => {
    const workspacePath = requireActiveWorkspace()
    const workspaceId = activeWorkspaceId
    const tex = await requireWorkspaceFile(workspacePath, texPath, '.tex')
    checkWorkspace(workspacePath, workspaceId)
    const selectedPath = path.join(workspacePath, tex.relativePath)
    selectedTexPath = selectedPath
    await orca.storage.set(`${STORAGE_SELECTED_PREFIX}${workspacePath}`, selectedPath)
    checkWorkspace(workspacePath, workspaceId)
    const existingPdf = await inspectPdf(workspacePath, pdfPathForTex(tex.path))
    checkWorkspace(workspacePath, workspaceId)
    return { selectedPath, existingPdf }
  })

  orca.panels.handle('tex.build', ({ path: texPath, compiler }) => runBuild(texPath, compiler))

  orca.panels.handle('tex.readPdfChunk', async ({ pdfPath, offset, length }) => {
    if (!Number.isSafeInteger(offset) || !Number.isSafeInteger(length)) {
      throw new Error('Expected integer PDF chunk offset and length.')
    }
    const workspacePath = requireActiveWorkspace()
    const workspaceId = activeWorkspaceId
    const pdf = await requireWorkspaceFile(workspacePath, pdfPath, '.pdf')
    checkWorkspace(workspacePath, workspaceId)
    const flags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0)
    const handle = await fsp.open(pdf.path, flags)
    try {
      const stat = await handle.stat()
      if (!stat.isFile() || stat.dev !== pdf.stat.dev || stat.ino !== pdf.stat.ino) {
        throw new Error('PDF changed before it could be opened.')
      }
      const safeOffset = Math.max(0, Math.min(offset, stat.size))
      const safeLen = Math.max(0, Math.min(length, MAX_CHUNK_BYTES, stat.size - safeOffset))
      const buf = Buffer.alloc(safeLen)
      const { bytesRead } = await handle.read(buf, 0, safeLen, safeOffset)
      checkWorkspace(workspacePath, workspaceId)
      return {
        chunkBase64: buf.subarray(0, bytesRead).toString('base64'),
        totalBytes: stat.size,
        mtimeMs: stat.mtimeMs,
        offset: safeOffset
      }
    } finally {
      await handle.close()
    }
  })

  orca.panels.handle('tex.synctexForward', async ({ texPath, line, column, pdfPath }) => {
    const col = typeof column === 'number' ? Math.max(0, column) : 0
    try {
      const workspacePath = requireActiveWorkspace()
      const workspaceId = activeWorkspaceId
      const [tex, pdf] = await Promise.all([
        requireWorkspaceFile(workspacePath, texPath, '.tex'),
        requireWorkspaceFile(workspacePath, pdfPath, '.pdf')
      ])
      if (!(await hasWorkspaceSynctex(workspacePath, pdf.path))) return { hit: null }
      checkWorkspace(workspacePath, workspaceId)
      const res = await runCommand(
        'synctex',
        ['view', '-i', `${Math.max(1, line)}:${col}:${tex.path}`, '-o', pdf.path],
        { cwd: path.dirname(pdf.path), env: synctexEnv, timeoutMs: 5_000 }
      )
      checkWorkspace(workspacePath, workspaceId)
      const hit = parseSynctexView(res.stdout.toString('utf8'))
      return { hit }
    } catch (err) {
      orca.log(`synctex view failed: ${String(err)}`)
      return { hit: null }
    }
  })

  orca.panels.handle('tex.synctexInverse', async ({ pdfPath, page, x, y, openInOrca }) => {
    try {
      if (!Number.isSafeInteger(page) || page < 1 || !Number.isFinite(x) || !Number.isFinite(y)) return { hit: null }
      const workspacePath = requireActiveWorkspace()
      const workspaceId = activeWorkspaceId
      const pdf = await requireWorkspaceFile(workspacePath, pdfPath, '.pdf')
      if (!(await hasWorkspaceSynctex(workspacePath, pdf.path))) return { hit: null }
      const cwd = path.dirname(pdf.path)
      checkWorkspace(workspacePath, workspaceId)
      const res = await runCommand(
        'synctex',
        ['edit', '-o', `${page}:${x.toFixed(2)}:${y.toFixed(2)}:${pdf.path}`],
        { cwd, env: synctexEnv, timeoutMs: 5_000 }
      )
      const match = parseSynctexEdit(res.stdout.toString('utf8'), workspacePath, cwd)
      if (!match) return { hit: null }
      const source = await requireWorkspaceFile(workspacePath, match.filePath, '.tex')
      checkWorkspace(workspacePath, workspaceId)
      const hit = {
        filePath: path.join(workspacePath, source.relativePath),
        relPath: source.relativePath.split(path.sep).join('/'),
        line: match.line
      }
      orca.panels.post('tex.jumpToSource', hit)
      if (openInOrca && workspaceId) {
        try {
          await orca.host.call('editor.open', { workspaceId, path: hit.relPath })
        } catch (err) {
          orca.log(`editor.open failed: ${String(err)}`)
        }
      }
      return { hit }
    } catch (err) {
      orca.log(`synctex edit failed: ${String(err)}`)
      return { hit: null }
    }
  })

  orca.panels.handle('tex.openDiagnosticSource', async ({ filePath, line }) => {
    if (!path.isAbsolute(filePath) || !Number.isSafeInteger(line) || line < 1) return { opened: false }

    let jump: DiagnosticJump | null = null
    try {
      const workspacePath = requireActiveWorkspace()
      const workspaceId = activeWorkspaceId
      if (!workspaceId) return { opened: false }
      const tex = await requireWorkspaceFile(workspacePath, filePath, '.tex')
      checkWorkspace(workspacePath, workspaceId)
      const hit = {
        filePath: path.join(workspacePath, tex.relativePath),
        relPath: tex.relativePath.split(path.sep).join('/'),
        line
      }

      // The custom editor may load either before or after editor.open settles.
      jump = { hit, workspaceId, expiresAt: Date.now() + 15_000 }
      pendingDiagnosticJump = jump
      await orca.host.call('editor.open', { workspaceId, path: hit.relPath })
      checkWorkspace(workspacePath, workspaceId)
      if (pendingDiagnosticJump === jump) orca.panels.post('tex.jumpToSource', { ...hit, diagnostic: true })
      return { opened: true }
    } catch (err) {
      if (jump && pendingDiagnosticJump === jump) pendingDiagnosticJump = null
      orca.log('Could not open build diagnostic source: ' + String(err))
      return { opened: false }
    }
  })

  orca.panels.handle('tex.takeDiagnosticJump', async ({ filePath }) => {
    const jump = pendingDiagnosticJump
    if (stopped || !jump || jump.expiresAt < Date.now() || jump.workspaceId !== activeWorkspaceId ||
        path.relative(jump.hit.filePath, filePath) !== '') return { line: null }
    pendingDiagnosticJump = null
    return { line: jump.hit.line }
  })

  orca.panels.handle('tex.setAutoBuild', async ({ enabled }) => {
    await orca.storage.set(STORAGE_AUTOBUILD, enabled)
    if (!enabled) cancelScheduledBuild()
    return { enabled }
  })

  orca.panels.handle('tex.openExternalPdf', async ({ pdfPath }) => {
    try {
      const workspacePath = requireActiveWorkspace()
      const workspaceId = activeWorkspaceId
      const pdf = await requireWorkspaceFile(workspacePath, pdfPath, '.pdf')
      checkWorkspace(workspacePath, workspaceId)
      if (process.platform === 'win32') {
        // Use the OS file association with a literal FileName supplied as data.
        const script = [
          "$ErrorActionPreference = 'Stop'",
          '$info = New-Object System.Diagnostics.ProcessStartInfo',
          '$info.FileName = $env:ORCA_PDF_PATH',
          '$info.UseShellExecute = $true',
          '[void][System.Diagnostics.Process]::Start($info)'
        ].join('; ')
        const systemRoot = env.SystemRoot ?? env.SYSTEMROOT ?? env.WINDIR
        if (!systemRoot || !path.isAbsolute(systemRoot)) return { opened: false }
        const powershell = path.join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
        const res = await runCommand(powershell, ['-NoProfile', '-NonInteractive', '-Command', script], {
          env: { ...env, ORCA_PDF_PATH: pdf.path },
          timeoutMs: 5_000
        })
        return { opened: res.code === 0 }
      }
      const cmd = process.platform === 'darwin' ? 'open' : 'xdg-open'
      const res = await runCommand(cmd, [pdf.path], { env, timeoutMs: 5_000 })
      return { opened: res.code === 0 }
    } catch {
      return { opened: false }
    }
  })

  orca.panels.handle('tex.identifyFile', async ({ head, length }) => {
    const files = await ensureInitialized()
    const workspacePath = activeWorkspacePath
    const workspaceId = activeWorkspaceId
    if (!workspacePath) return { filePath: null, rootPath: null }

    let candidates = files
    const jump = pendingDiagnosticJump
    if (jump && jump.workspaceId === workspaceId && jump.expiresAt >= Date.now()) {
      const pending = await requireWorkspaceFile(workspacePath, jump.hit.filePath, '.tex').catch(() => null)
      if (pending) {
        const pendingPath = path.join(workspacePath, pending.relativePath)
        const requested = files.find((file) => path.relative(file.absPath, pendingPath) === '') ?? {
          absPath: pendingPath,
          relPath: pending.relativePath.split(path.sep).join('/'),
          isRoot: await isRootTexFile(pending.path)
        }
        candidates = [requested, ...files.filter((file) => file !== requested)]
      }
    }
    let matched: TexFileEntry | null = null
    let partialMatch: TexFileEntry | null = null
    for (const f of candidates) {
      try {
        const tex = await requireWorkspaceFile(workspacePath, f.absPath, '.tex')
        const content = await fsp.readFile(tex.path, 'utf8')
        if (!content.startsWith(head)) continue
        if (Math.abs(content.length - length) < 64) {
          matched = f
          break
        }
        if (head.length >= 24 && !partialMatch) partialMatch = f
      } catch {
        // continue
      }
    }
    checkWorkspace(workspacePath, workspaceId)
    matched ??= partialMatch
    const rootPath = matched?.isRoot
      ? matched.absPath
      : selectedTexPath ?? files.find((f) => f.isRoot)?.absPath ?? files[0]?.absPath ?? null
    return {
      filePath: matched?.absPath ?? null,
      rootPath
    }
  })

  // Recompile after an explicit save and after Orca has written the file.
  orca.hooks.on('editor.save.before', async (event, next) => {
    const workspacePath = activeWorkspacePath
    const workspaceId = activeWorkspaceId
    const extension = path.extname(event.path).toLowerCase()
    if (stopped || !workspacePath || event.workspaceId !== workspaceId || !SAVE_EXTENSIONS.has(extension)) {
      return next(event)
    }
    const { autoBuild } = await getSettings()
    if (!autoBuild) return next(event)
    checkWorkspace(workspacePath, workspaceId)
    clearTimeout(saveTimer)
    saveTimer = setTimeout(() => {
      saveTimer = undefined
      const buildAfterSave = async () => {
        const saved = await requireWorkspaceFile(workspacePath, event.path, extension)
        const target = selectedTexPath ?? (extension === '.tex' && await isRootTexFile(saved.path) ? saved.path : null)
        checkWorkspace(workspacePath, workspaceId)
        if (target) await runBuild(target, undefined, 'save')
      }
      void buildAfterSave().catch((err) => orca.log(`Save build skipped: ${String(err)}`))
    }, 250)
    return next(event)
  })

  // --- Workspace Change Event ---
  orca.events.on('workspace.changed', async () => {
    const ws = await resolveWorkspace()
    if (stopped || (ws.rootPath === activeWorkspacePath && ws.id === activeWorkspaceId)) return
    const files = await ensureInitialized(ws)
    const existingPdf = await inspectSelectedPdf()
    orca.panels.post('tex.workspaceChanged', {
      workspaceName: activeWorkspaceName,
      workspacePath: activeWorkspacePath,
      files,
      selectedPath: selectedTexPath,
      existingPdf
    })
  })

  await ensureInitialized()
}

export {}

export interface TexFileEntry {
  relPath: string
  absPath: string
  isRoot: boolean
}

export interface SourceLocation {
  filePath: string
  line: number
}

export interface DiagnosticItem {
  level: 'error' | 'warning'
  message: string
  location?: SourceLocation
}

export interface PdfInfo {
  pdfPath: string
  pages: number
  widthPts: number
  heightPts: number
  mtimeMs: number
  sizeBytes: number
  hasSynctex: boolean
}

export interface BuildResult {
  ok: boolean
  texPath: string
  compiler: string
  durationMs: number
  exitCode: number | null
  pdf: PdfInfo | null
  diagnostics: DiagnosticItem[]
  logTail: string
  builtAt: number
}

export interface SynctexForwardHit {
  page: number
  h: number
  v: number
  W: number
  H: number
}

export interface SynctexInverseHit extends SourceLocation {
  relPath: string
}

export interface InitState {
  workspaceName: string | null
  workspacePath: string | null
  files: TexFileEntry[]
  selectedPath: string | null
  autoBuild: boolean
  compiler: string
  lastBuild: BuildResult | null
  existingPdf: PdfInfo | null
  tools: {
    latexmk: boolean
    synctex: boolean
  }
}

declare module 'orca' {
  interface PluginRequests {
    'tex.init': { output: InitState }
    'tex.scan': {
      output: {
        workspaceName: string | null
        workspacePath: string | null
        files: TexFileEntry[]
      }
    }
    'tex.select': {
      input: { path: string }
      output: { selectedPath: string; existingPdf: PdfInfo | null }
    }
    'tex.build': {
      input: { path: string; compiler?: string }
      output: BuildResult
    }
    'tex.readPdfChunk': {
      input: { pdfPath: string; offset: number; length: number }
      output: { chunkBase64: string; totalBytes: number; mtimeMs: number; offset: number }
    }
    'tex.synctexForward': {
      input: { texPath: string; line: number; column?: number; pdfPath: string }
      output: { hit: SynctexForwardHit | null }
    }
    'tex.synctexInverse': {
      input: { pdfPath: string; page: number; x: number; y: number; openInOrca?: boolean }
      output: { hit: SynctexInverseHit | null }
    }
    'tex.openDiagnosticSource': {
      input: SourceLocation
      output: { opened: boolean }
    }
    'tex.takeDiagnosticJump': {
      input: { filePath: string }
      output: { line: number | null }
    }
    'tex.setAutoBuild': {
      input: { enabled: boolean }
      output: { enabled: boolean }
    }
    'tex.openExternalPdf': {
      input: { pdfPath: string }
      output: { opened: boolean }
    }
    'tex.identifyFile': {
      input: { head: string; length: number }
      output: { filePath: string | null; rootPath: string | null }
    }
  }
  interface PluginPanelEvents {
    'tex.workspaceChanged': {
      workspaceName: string | null
      workspacePath: string | null
      files: TexFileEntry[]
      selectedPath: string | null
      existingPdf: PdfInfo | null
    }
    'tex.buildStarted': {
      path: string
      trigger: 'manual' | 'watch' | 'save'
    }
    'tex.buildFinished': BuildResult
    'tex.jumpToSource': SynctexInverseHit & { diagnostic?: boolean }
  }
}

# LaTeX Preview for Orca

Live **PDF.js** vector preview, automatic rebuild on save, LaTeX syntax highlighting, and **bidirectional SyncTeX** for `.tex` files inside [Orca](https://www.onorca.dev).

## Features

- **LaTeX Studio (Custom `.tex` Editor)**: Side-by-side `.tex` editor with syntax highlighting, active-line indicator, resizable split divider, and live vector PDF preview. Use **Word Wrap** for long lines, **Find** (`⌘F` / `Ctrl+F`) to search the current file, and **Outline** to jump to headings.
- **Sidebar Preview Panel**: Dedicated `LaTeX Preview` sidebar panel for viewing and building any `.tex` file in the active workspace.
- **Real Vector PDF.js Rendering**: Crisp HiDPI `<canvas>` rendering with selectable/copyable text, single-page (`1P`) and two-page side-by-side (`2P`) layouts, zoom (`−` / `Fit` / `+`), and scroll-position preservation across rebuilds.
- **Auto-Build on Save**: Recompiles after you save a `.tex`, `.bib`, `.sty`, `.cls`, or `.bst` file in Orca. Opening a `.tex` file loads any existing PDF preview.
- **Bidirectional SyncTeX**:
  - **TeX → PDF**: `⌘+Click` (or `Ctrl+Click`) in the code editor, or click **Sync**, to jump to and highlight the corresponding location in the PDF.
  - **PDF → TeX**: `⌘+Click` (or **Double-Click**) anywhere in the PDF to jump directly to the matching source file and line.
- **Build Diagnostics**: Click a diagnostic with a `.tex` path and line number in **Log** to open the matching source location, including in another file.

## Requirements

A local TeX distribution available on your `PATH` (e.g., [MacTeX](https://www.tug.org/mactex/) or [TeX Live](https://www.tug.org/texlive/)):

- `latexmk` (default compiler; `pdflatex`, `xelatex`, and `lualatex` are also selectable in Settings)
- `synctex` (included with MacTeX / TeX Live) for bidirectional SyncTeX
- `pdfinfo` (optional, for fast initial page metadata)

## Install

Download the plugin source. In Orca, open **Settings → Plugins → Add → From folder** and select the folder containing `orca-plugin.json`.

Because this plugin runs a local Node.js worker to invoke your TeX compiler and read workspace files, Orca will display the requested permissions and ask for your explicit approval before enabling it.

## Settings

Open **Settings → Plugins → LaTeX Preview** in Orca:

- **LaTeX Compiler**: `latexmk` (default), `pdflatex`, `xelatex`, or `lualatex`
- **Auto-build on save**: Enable or disable recompilation from Orca's save hook.

Builds write the PDF and auxiliary files such as `.aux`, `.log`, and `.synctex.gz` next to the source `.tex` file in the workspace. Builds disable TeX shell escape and skip latexmk startup files, including project `.latexmkrc` files.

## License

MIT — see [LICENSE](./LICENSE). Includes bundled [PDF.js](https://mozilla.github.io/pdf.js/) (`pdfjs-dist` v4.10.38) licensed under the Apache License 2.0.

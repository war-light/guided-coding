// Resolve a step anchor (file + symbol path such as "Class.method") to a line, robust to edits.
import * as vscode from "vscode"

const KINDS = new Set([vscode.SymbolKind.Function, vscode.SymbolKind.Method, vscode.SymbolKind.Class, vscode.SymbolKind.Variable, vscode.SymbolKind.Constant])

function fromSymbols(symbols: vscode.DocumentSymbol[], path: string[]): vscode.Range | undefined {
  let level = symbols
  let found: vscode.DocumentSymbol | undefined
  for (const part of path) {
    found = level.find((s) => s.name === part && KINDS.has(s.kind)) ?? level.find((s) => s.name === part)
    if (!found) return undefined
    level = found.children
  }
  return found?.selectionRange
}

/** Fallback when no language server answers: a def/class/function/const line, nested by indentation for dotted paths. */
function fromText(doc: vscode.TextDocument, path: string[]): vscode.Range | undefined {
  let from = 0
  let minIndent = -1
  let hit: vscode.Range | undefined
  for (const part of path) {
    const re = new RegExp(`^(\\s*)(?:async\\s+)?(?:def|class|function|const|let|var|export\\s+(?:async\\s+)?function|export\\s+const)\\s+${part}\\b`)
    hit = undefined
    for (let i = from; i < doc.lineCount; i++) {
      const m = re.exec(doc.lineAt(i).text)
      if (m && m[1].length > minIndent) {
        const col = doc.lineAt(i).text.indexOf(part, m[1].length)
        hit = new vscode.Range(i, col, i, col + part.length)
        from = i + 1
        minIndent = m[1].length
        break
      }
    }
    if (!hit) return undefined
  }
  return hit
}

export async function resolveAnchor(uri: vscode.Uri, symbol?: string): Promise<vscode.Range> {
  const doc = await vscode.workspace.openTextDocument(uri)
  if (!symbol) return new vscode.Range(0, 0, 0, 0)
  const path = symbol.split(".")
  try {
    const symbols = await vscode.commands.executeCommand<vscode.DocumentSymbol[]>("vscode.executeDocumentSymbolProvider", uri)
    const r = symbols?.length && "children" in symbols[0] ? fromSymbols(symbols, path) : undefined
    if (r) return r
  } catch {
    // no symbol provider: fall through
  }
  return fromText(doc, path) ?? new vscode.Range(0, 0, 0, 0)
}

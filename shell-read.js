// Recognize simple literal reads from the recorded command. The plugin never runs it.
export function shellReadPaths(input) {
  if (typeof input?.command !== "string" || input.background) return []
  const command = input.command.trim()
  if (!command || /[\r\n|;&<>$`*?\[\]{}()!#%,~^]/.test(command)) return []
  const invocation = /^(cat(?:\.exe)?|Get-Content[ \t]+-LiteralPath)[ \t]+(.+)$/i.exec(command)
  if (!invocation) return []

  const args = invocation[2]
  const word = /(?:"([^"]+)"|'([^']+)'|([^ \t"']+))(?:[ \t]+|$)/gy
  const paths = []
  let end = 0
  for (const token of args.matchAll(word)) {
    const file = token[1] ?? token[2] ?? token[3]
    if (!file || /^[-@]/.test(file) || token[1]?.endsWith("\\") || token[3]?.includes("\\")) return []
    paths.push(file)
    end = token.index + token[0].length
  }
  if (end !== args.length || (invocation[1].toLowerCase().startsWith("get-content") && paths.length !== 1)) return []
  return paths
}

export function testRunner(command) {
  if (typeof command !== "string" || !command || /[\r\n|;&<>]/.test(command)) return
  const invocation = /^(npm(?:\.cmd)?|pnpm(?:\.cmd)?|yarn(?:\.cmd)?|bun(?:\.exe)?|go(?:\.exe)?|cargo(?:\.exe)?)\s+test(?:\s|$)/i.exec(command)
  if (invocation) return `${invocation[1].toLowerCase().replace(/\.(?:cmd|exe)$/, "")} test`
  if (/^node(?:\.exe)?\s+--test(?:\s|$)/i.test(command)) return "node --test"
  const python = /^(?:python(?:3(?:\.\d+)?|\.exe)?|py(?:\.exe)?)\s+-m\s+(pytest|unittest)(?:\s|$)/i.exec(command)
  if (python) return python[1].toLowerCase()
  if (/^pytest(?:\.exe)?(?:\s|$)/i.test(command)) return "pytest"
}

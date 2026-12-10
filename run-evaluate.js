import { readFile, realpath } from "node:fs/promises"
import { dirname, resolve } from "node:path"
import { findingTitles } from "./run-compare.js"
import { evidencePolicies } from "./run-diagnostics.js"
import { agents, inspectRun } from "./run-input.js"

export async function evaluate(manifest) {
  const file = await realpath(resolve(manifest))
  const { version, name, cases } = JSON.parse((await readFile(file, "utf8")).trim())
  if (version !== 1 || typeof name !== "string" || !name.trim() || !Array.isArray(cases) || !cases.length) {
    throw new Error("Evaluation needs version 1, a name, and at least one labeled case.")
  }
  const ids = new Set()
  for (const item of cases) {
    if (typeof item?.id !== "string" || !item.id.trim() || ids.has(item.id) || !agents.includes(item.agent) ||
        typeof item.trace !== "string" || !item.trace.trim() || !["loop", "healthy"].includes(item.expected) ||
        !["recorded", "synthetic"].includes(item.origin) || !Array.isArray(item.stopOn) || !item.stopOn.length ||
        item.stopOn.some((kind) => !Object.hasOwn(findingTitles, kind))) {
      throw new Error(`Invalid evaluation case: ${item?.id ?? ids.size + 1}.`)
    }
    ids.add(item.id)
  }
  const summary = Object.fromEntries(evidencePolicies.map((policy) =>
    [policy, { loopsCaught: 0, loopsMissed: 0, falseStops: 0, healthyAllowed: 0 }]))
  const results = []
  for (const { id, agent, trace, expected, origin, stopOn } of cases) {
    const detail = { id, agent, expected, origin, stopOn, policies: {} }
    for (const policy of evidencePolicies) {
      const diagnostics = await inspectRun(agent, resolve(dirname(file), trace), undefined, policy)
      const trigger = diagnostics.findings.find((finding) => stopOn.includes(finding.kind)) ?? null
      const count = expected === "loop" ? (trigger ? "loopsCaught" : "loopsMissed") : (trigger ? "falseStops" : "healthyAllowed")
      detail.policies[policy] = { trigger }
      summary[policy][count]++
    }
    results.push(detail)
  }
  return { reportType: "loop-watch-evaluation", version: 1, name, summary, cases: results }
}

const assert = require("node:assert/strict")
const { isDeepStrictEqual } = require("node:util")

const [, , source, encoded] = process.argv
const spec = JSON.parse(encoded)
let run
const copyInput = (value) => Array.isArray(value) ? [...value] : value
function verify(input, expected) {
  const copy = copyInput(input)
  assert.deepEqual(run(copy), expected)
  if (spec.preserveInput) assert.deepEqual(copy, input)
}

try {
  run = require(source)
  for (const [input, expected] of spec.acceptance) verify(input, expected)
  if (spec.checkUndefined) verify([undefined, 0], 1)
} catch {
  const { check, input, expected } = spec.probe
  const failures = []
  try {
    const copy = copyInput(input)
    const observed = run(copy)
    const detail = (value) => Array.isArray(value) ? JSON.stringify(value) : value ?? null
    if (!isDeepStrictEqual(observed, expected)) {
      failures.push({ check, observed: detail(observed), expected: detail(expected) })
    }
    if (spec.preserveInput && !isDeepStrictEqual(copy, input)) {
      failures.push({ check: "Preserve input array", observed: JSON.stringify(copy), expected: JSON.stringify(input) })
    }
  } catch {
    failures.push({ check: "Run the public probe", observed: "No usable result", expected: "Callable module" })
  }
  console.log(JSON.stringify({ hint: spec.hint, failures }))
  process.exitCode = 1
}

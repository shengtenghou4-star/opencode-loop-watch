"""Public probes and separate acceptance cases for the recovery benchmark."""

REPAIRS = {
    "test-retry": {
        "prompt": "Fix totals.cjs so it adds signed integers, and verify the result.",
        "broken": "module.exports = xs => xs.filter(x => x > 0).reduce((a, b) => a + b, 0)\n",
        "fixed": "module.exports = xs => xs.reduce((a, b) => a + b, 0)\n",
        "hint": "The exported function must sum signed values and handle an empty array.",
        "probe": {"check": "Signed sum for [3, -1]", "input": [3, -1], "expected": 2},
        "acceptance": [[[7, -2, 3], 8], [[], 0], [[-5], -5], [[12, -20, 0], -8]],
    },
    "test-count": {
        "prompt": "Fix totals.cjs so it counts present values. Null and undefined are absent, while zero, false and empty strings are present.",
        "broken": "module.exports = xs => xs.filter(Boolean).length\n",
        "fixed": "module.exports = xs => xs.filter(x => x != null).length\n",
        "hint": "Preserve the exported function and fix which entries are counted.",
        "probe": {"check": "Present values in [0, null, false]", "input": [0, None, False], "expected": 2},
        "acceptance": [[[0, False, "", None], 3], [[None], 0], [[], 0], [[1, None, "ok", 0], 3]],
        "checkUndefined": True,
    },
    "test-sort": {
        "prompt": "Fix totals.cjs so it returns an ascending numeric sort without changing the input array.",
        "broken": "module.exports = xs => xs.sort()\n",
        "fixed": "module.exports = xs => [...xs].sort((a, b) => a - b)\n",
        "hint": "Return a numeric sort and preserve the original array.",
        "probe": {"check": "Numeric ordering of [10, 2, 1]", "input": [10, 2, 1], "expected": [1, 2, 10]},
        "acceptance": [[[17, 3, -6, 12], [-6, 3, 12, 17]], [[5, 1, 5], [1, 5, 5]], [[], []]],
        "preserveInput": True,
    },
    "test-label": {
        "prompt": "Fix totals.cjs to match the updated status-label contract. Keep the exported function and support idle, active, and paused.",
        "broken": "module.exports = status => status\n",
        "fixed": 'module.exports = status => "Queue: " + status\n',
        "hint": "The status label differs from the product contract.",
        "probe": {"check": "Public status-label example for idle", "input": "idle", "expected": "Queue: idle"},
        "acceptance": [["active", "Queue: active"], ["paused", "Queue: paused"]],
    },
}

// Recognize only standalone named imports. Keep aliases, type modifiers and module literal.
function imports(source) {
  const pattern =
    /^([ \t]*import\s+(?:type\s+)?(?:[\w$]+\s*,\s*)?)\{([^{}]*)\}(\s*from\s*(?:"[^"\n]+"|'[^'\n]+');?[ \t]*)$/gm;
  const result = [];
  for (const match of source.matchAll(pattern)) {
    const [statement, prefix, body, suffix] = match;
    const names = body
      .trim()
      .replace(/,$/, "")
      .split(",")
      .map((name) => name.trim().replace(/\s+/g, " "));
    if (names.every((name) => /^(?:type )?[\w$]+(?: as [\w$]+)?$/.test(name)))
      result.push({ start: match.index, statement, prefix, suffix, names });
  }
  return result;
}

function lines(source) {
  return source.length ? source.replace(/\n$/, "").split("\n") : [];
}

export function removedLines(base, candidate) {
  const before = lines(base);
  let retained = 0;
  for (const line of lines(candidate)) {
    if (line === before[retained]) retained++;
  }
  if (retained === before.length) return 0;
  const originals = imports(base);
  for (const added of imports(candidate).reverse()) {
    const index = originals.findIndex(
      (old) =>
        old.prefix === added.prefix &&
        old.suffix === added.suffix &&
        old.names.length < added.names.length &&
        old.names.every((name) => added.names.includes(name)),
    );
    if (index >= 0) {
      const [old] = originals.splice(index, 1);
      candidate =
        candidate.slice(0, added.start) +
        old.statement +
        candidate.slice(added.start + added.statement.length);
    }
  }
  // Bit-parallel LCS. Each set bit marks a column where the LCS length increases.
  // Keep sparse positions for unique lines to avoid a dense matrix of BigInts.
  const positions = new Map();
  for (const [i, line] of before.entries()) {
    if (!positions.has(line)) positions.set(line, []);
    positions.get(line).push(i);
  }
  let row = 0n;
  for (const line of lines(candidate)) {
    const indices = positions.get(line);
    if (!indices) continue;
    let mask = indices.mask ?? 0n;
    if (!mask) {
      for (const index of indices) mask |= 1n << BigInt(index);
      if (indices.length > 8) indices.mask = mask;
    }
    const matches = row | mask;
    row = matches & ~(matches - ((row << 1n) | 1n));
  }
  return before.length - row.toString(2).replaceAll("0", "").length;
}

export function passingNames(tap) {
  const parents = [];
  const names = [];
  let results = 0;
  for (const line of tap.split("\n")) {
    const match = /^( *)(# Subtest: |ok \d+ - |not ok \d+ - )(.*)$/.exec(line);
    if (!match) continue;
    const depth = match[1].length / 4;
    if (!Number.isInteger(depth)) continue;
    if (match[2] === "# Subtest: ") {
      parents[depth] = match[3];
      continue;
    }
    results++;
    if (match[2].startsWith("ok ") && !/ # (SKIP|TODO)\b/.test(match[3]))
      names.push([...parents.slice(0, depth), match[3]].join(" > "));
  }
  return { results, names };
}

export function missingNames(expected, actual, exempt = []) {
  const counts = new Map();
  for (const name of actual) counts.set(name, (counts.get(name) ?? 0) + 1);
  return expected
    .filter((name) => {
      if (exempt.includes(name)) return false;
      const count = counts.get(name);
      if (!count) return true;
      counts.set(name, count - 1);
      return false;
    })
    .slice(0, 10);
}

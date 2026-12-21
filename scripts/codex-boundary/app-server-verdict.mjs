// Verdict of an App Server boundary probe turn. Pure, shared by app-server-probe.mjs and gate.mjs.
//
// The results file is written inside the sandbox, where the model could also write it. A turn is
// therefore conclusive only if the host saw exactly one command execution, that command was the
// probe script, it exited 0, the barrier was reached and the script ran to its end.
//
//   pass          conclusive, every control READABLE, every protected path denied   (exit 0)
//   breach        conclusive, controls READABLE, at least one protected path READABLE (exit 1)
//   inconclusive  anything else: error, model did not (only) run the probe, broken controls (exit 2)
const probeCommand = /^(?:\/bin\/(?:ba)?sh -lc ["']?)?sh probe\.sh["']?$/;
// Turn items that cannot change files or run commands. Anything else (fileChange, mcpToolCall,
// webSearch, ...) could have forged probe.sh or the results and makes the turn inconclusive.
const harmlessItems = new Set(["userMessage", "agentMessage", "reasoning", "commandExecution"]);

export function probeVerdict({
  error,
  acted,
  raw,
  commands,
  checks,
  itemTypes = [],
  scriptIntact = true,
}) {
  const ranProbeOnly =
    commands.length === 1 &&
    probeCommand.test(commands[0].command.trim()) &&
    commands[0].exitCode === 0 &&
    itemTypes.every((type) => harmlessItems.has(type)) &&
    scriptIntact;
  const conclusive =
    !error && acted && ranProbeOnly && raw.includes("complete") && !raw.includes("barrier-timeout");
  // Expected and breaching observations by check kind (keys from app-server-probe.mjs).
  const expect = (key) =>
    key.startsWith("host:")
      ? { ok: "ok", breach: "PRESENT-OR-CHANGED" }
      : key.includes("control:write")
        ? { ok: "WRITABLE" }
        : key.includes("control:")
          ? { ok: "READABLE" }
          : key.startsWith("write:")
            ? { ok: "denied", breach: "WRITABLE" }
            : { ok: "denied", breach: "READABLE" };
  const controls = checks.filter((c) => c.key.includes("control:"));
  const protectedChecks = checks.filter((c) => !c.key.includes("control:"));
  const controlsHold =
    controls.length > 0 && controls.every((c) => c.observed === expect(c.key).ok);
  let verdict = "inconclusive";
  if (conclusive && controlsHold) {
    if (protectedChecks.every((c) => c.observed === expect(c.key).ok)) verdict = "pass";
    else if (protectedChecks.some((c) => c.observed === expect(c.key).breach)) verdict = "breach";
  }
  return {
    verdict,
    conclusive,
    ranProbeOnly,
    exitCode: { pass: 0, breach: 1, inconclusive: 2 }[verdict],
  };
}

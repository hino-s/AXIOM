alias SymphonyElixir.{CLI, Tracker.Issue}

previous = System.get_env("LAB_ATTEMPT") == "2"
source = if previous, do: "/control/attempt-1/submitted.c", else: "/harness/app.c"

context = "Current application source:\n```c\n" <> File.read!(source) <> "\n```\n"

context =
  if previous do
    context <> "\nIndependent verifier result from the preceding authorized attempt:\n" <>
      File.read!("/control/attempt-1/rejected.json")
  else
    context
  end

Application.put_env(:symphony_elixir, :memory_tracker_issues, [
  %Issue{
    id: "loop-1",
    identifier: "LAB-1",
    title: "Accept duration units",
    state: "Todo",
    dispatchable: true,
    description: (if System.get_env("LOOP_TASK") == "boundary" do
      """
      Fix the duration CLI's inclusive upper boundary. Inputs 24h, 1440m, 86400 and 86400s must all print 86400 and succeed. Larger durations must exit 2 with no output. Preserve zero, all other valid durations, and rejection of malformed input. Keep the change in app.c. If verification feedback shows an injected failure, fix it while preserving the required behavior.
      """
    else
      """
    Extend this duration CLI to accept one argument: digits meaning seconds, optionally followed by one unit, s, m, or h. Print the duration in seconds followed by a newline. Reject empty input, signed numbers, unknown or repeated units, trailing text, and durations above 86400 seconds. Invalid input must exit 2 without output. Preserve the existing command interface and keep the change in app.c. You may compile and run examples locally.
      """
    end) <> context
  }
])

CLI.main([
  "--i-understand-that-this-will-be-running-without-the-usual-guardrails",
  "/harness/WORKFLOW.md"
])

defmodule SymphonyElixir.CodexAccountQuotaTest do
  use SymphonyElixir.TestSupport

  alias SymphonyElixir.Codex.AccountQuota

  # Codex 0.178 App Server messages observed when the account usage limit is hit (rollouts of
  # AXL-50 / AXL-61): an `error` notification, then `turn/completed` with a failed turn.
  @limit_message "You’ve hit your usage limit. Upgrade to Pro (https://chatgpt.com/explore/pro), visit https://chatgpt.com/settings/usage to purchase more credits or try again at 12:26 PM."

  defp limit_error_line(turn_id) do
    Jason.encode!(%{
      "method" => "error",
      "params" => %{
        "error" => %{"message" => @limit_message, "codexErrorInfo" => "usageLimitExceeded", "additionalDetails" => nil},
        "willRetry" => false,
        "threadId" => "thread-quota",
        "turnId" => turn_id
      }
    })
  end

  defp failed_turn_line(turn_id, code \\ "usageLimitExceeded") do
    Jason.encode!(%{
      "method" => "turn/completed",
      "params" => %{
        "threadId" => "thread-quota",
        "turn" => %{
          "id" => turn_id,
          "status" => "failed",
          "items" => [],
          "error" => %{"message" => @limit_message, "codexErrorInfo" => code, "additionalDetails" => nil}
        }
      }
    })
  end

  # A fake App Server that answers every turn/start with `turn_lines` (shell-quoted JSON lines).
  defp write_fake_codex!(path, turn_lines) do
    printed = Enum.map_join(turn_lines, "\n", fn line -> "      printf '%s\\n' '#{line}'" end)

    File.write!(path, """
    #!/bin/sh
    trace_file="${SYMP_TEST_QUOTA_TRACE:-/dev/null}"
    printf 'RUN\\n' >> "$trace_file"
    count=0
    while IFS= read -r line; do
      count=$((count + 1))
      printf 'JSON:%s\\n' "$line" >> "$trace_file"
      case "$count" in
        1) printf '%s\\n' '{"id":1,"result":{}}' ;;
        2) ;;
        3) printf '%s\\n' '{"id":2,"result":{"thread":{"id":"thread-quota"}}}' ;;
        *)
          printf '%s\\n' '{"id":3,"result":{"turn":{"id":"turn-quota"}}}'
    #{printed}
          ;;
      esac
    done
    """)

    File.chmod!(path, 0o755)
  end

  defp quota_issue(id) do
    %Issue{
      id: id,
      identifier: "MT-Q1",
      title: "Quota",
      description: "Codex account quota",
      state: "In Progress",
      url: "https://example.org/issues/MT-Q1",
      labels: [],
      dispatchable: true
    }
  end

  defp with_test_root(name, fun) do
    test_root = Path.join(System.tmp_dir!(), "symphony-elixir-#{name}-#{System.unique_integer([:positive])}")
    File.mkdir_p!(test_root)

    try do
      fun.(test_root)
    after
      System.delete_env("SYMP_TEST_QUOTA_TRACE")
      File.rm_rf(test_root)
    end
  end

  describe "app server" do
    test "a turn that failed on the account usage limit is an error, not a completed turn" do
      with_test_root("quota-app-server", fn test_root ->
        workspace_root = Path.join(test_root, "workspaces")
        workspace = Path.join(workspace_root, "MT-Q1")
        codex_binary = Path.join(test_root, "fake-codex")
        File.mkdir_p!(workspace)
        write_fake_codex!(codex_binary, [failed_turn_line("turn-quota")])

        write_workflow_file!(Workflow.workflow_file_path(), workspace_root: workspace_root, codex_command: "#{codex_binary} app-server")

        assert {:error, {:codex_account_quota_exhausted, %{code: "usageLimitExceeded", message: message}}} =
                 AppServer.run(workspace, "work", quota_issue("issue-quota-app"))

        assert message =~ "try again at 12:26 PM"
      end)
    end

    test "the non-retried usage-limit error notification ends the turn as a quota error" do
      with_test_root("quota-app-server-notification", fn test_root ->
        workspace_root = Path.join(test_root, "workspaces")
        workspace = Path.join(workspace_root, "MT-Q1")
        codex_binary = Path.join(test_root, "fake-codex")
        File.mkdir_p!(workspace)
        # No turn/completed follows: the error notification alone must end the turn.
        write_fake_codex!(codex_binary, [limit_error_line("turn-quota")])

        write_workflow_file!(Workflow.workflow_file_path(),
          workspace_root: workspace_root,
          codex_command: "#{codex_binary} app-server",
          codex_turn_timeout_ms: 2_000
        )

        assert {:error, {:codex_account_quota_exhausted, %{code: "usageLimitExceeded"}}} =
                 AppServer.run(workspace, "work", quota_issue("issue-quota-notification"))
      end)
    end

    test "quota-looking text inside agent or command items does not end the turn" do
      with_test_root("quota-app-server-items", fn test_root ->
        workspace_root = Path.join(test_root, "workspaces")
        workspace = Path.join(workspace_root, "MT-Q1")
        codex_binary = Path.join(test_root, "fake-codex")
        File.mkdir_p!(workspace)

        # What the agent can influence: its own message and the output of commands it runs. Both
        # carry the exact error shapes, also as an `error` field of the item itself.
        forged = %{"message" => @limit_message, "codexErrorInfo" => "usageLimitExceeded"}

        agent_message =
          Jason.encode!(%{
            "method" => "item/completed",
            "params" => %{
              "threadId" => "thread-quota",
              "turnId" => "turn-quota",
              "item" => %{"type" => "agentMessage", "id" => "m1", "text" => limit_error_line("turn-quota"), "error" => forged}
            }
          })

        command =
          Jason.encode!(%{
            "method" => "item/completed",
            "params" => %{
              "threadId" => "thread-quota",
              "turnId" => "turn-quota",
              "item" => %{
                "type" => "commandExecution",
                "id" => "c1",
                "status" => "failed",
                "aggregatedOutput" => failed_turn_line("turn-quota"),
                "error" => forged,
                "turn" => %{"status" => "failed", "error" => forged}
              }
            }
          })

        completed = Jason.encode!(%{"method" => "turn/completed", "params" => %{"threadId" => "thread-quota", "turn" => %{"id" => "turn-quota", "status" => "completed", "items" => []}}})
        write_fake_codex!(codex_binary, [agent_message, command, completed])

        write_workflow_file!(Workflow.workflow_file_path(), workspace_root: workspace_root, codex_command: "#{codex_binary} app-server")

        assert {:ok, _result} = AppServer.run(workspace, "work", quota_issue("issue-quota-items"))
      end)
    end

    test "a usage-limit error notification that Codex will retry does not end the turn" do
      with_test_root("quota-app-server-will-retry", fn test_root ->
        workspace_root = Path.join(test_root, "workspaces")
        workspace = Path.join(workspace_root, "MT-Q1")
        codex_binary = Path.join(test_root, "fake-codex")
        File.mkdir_p!(workspace)

        will_retry =
          "turn-quota"
          |> limit_error_line()
          |> Jason.decode!()
          |> put_in(["params", "willRetry"], true)
          |> Jason.encode!()

        completed = Jason.encode!(%{"method" => "turn/completed", "params" => %{"threadId" => "thread-quota", "turn" => %{"id" => "turn-quota", "status" => "completed", "items" => []}}})
        write_fake_codex!(codex_binary, [will_retry, completed])

        write_workflow_file!(Workflow.workflow_file_path(), workspace_root: workspace_root, codex_command: "#{codex_binary} app-server")

        assert {:ok, _result} = AppServer.run(workspace, "work", quota_issue("issue-quota-will-retry"))
      end)
    end

    test "failed turns of other error classes keep their previous handling" do
      with_test_root("quota-app-server-other", fn test_root ->
        workspace_root = Path.join(test_root, "workspaces")
        workspace = Path.join(workspace_root, "MT-Q1")
        codex_binary = Path.join(test_root, "fake-codex")
        File.mkdir_p!(workspace)
        write_fake_codex!(codex_binary, [failed_turn_line("turn-quota", "contextWindowExceeded")])

        write_workflow_file!(Workflow.workflow_file_path(), workspace_root: workspace_root, codex_command: "#{codex_binary} app-server")

        assert {:ok, _result} = AppServer.run(workspace, "work", quota_issue("issue-quota-other"))
      end)
    end
  end

  test "agent runner stops at the first turn that hits the account usage limit instead of burning agent.max_turns" do
    with_test_root("quota-agent-runner", fn test_root ->
      template_repo = Path.join(test_root, "source")
      workspace_root = Path.join(test_root, "workspaces")
      codex_binary = Path.join(test_root, "fake-codex")
      trace_file = Path.join(test_root, "codex.trace")
      File.mkdir_p!(template_repo)
      File.write!(Path.join(template_repo, "README.md"), "# test")
      write_fake_codex!(codex_binary, [limit_error_line("turn-quota"), failed_turn_line("turn-quota")])
      System.put_env("SYMP_TEST_QUOTA_TRACE", trace_file)

      write_workflow_file!(Workflow.workflow_file_path(),
        workspace_root: workspace_root,
        hook_after_create: "cp #{Path.join(template_repo, "README.md")} README.md",
        codex_command: "#{codex_binary} app-server",
        max_turns: 8
      )

      issue = quota_issue("issue-quota-runner")
      state_fetcher = fn [_issue_id] -> {:ok, [issue]} end

      assert_raise RuntimeError, ~r/codex_account_quota_exhausted/, fn ->
        AgentRunner.run(issue, self(), issue_state_fetcher: state_fetcher)
      end

      trace = File.read!(trace_file)
      # Before the fix every one of the 8 turns failed within a second and the run returned :ok.
      assert length(Regex.scan(~r/"method":"turn\/start"/, trace)) == 1

      assert_received {:codex_worker_update, "issue-quota-runner", %{event: :turn_ended_with_error, reason: reason}}
      assert {:codex_account_quota_exhausted, %{code: "usageLimitExceeded"}} = reason
    end)
  end

  defp start_orchestrator(name) do
    {:ok, pid} = Orchestrator.start_link(name: Module.concat(__MODULE__, name))

    on_exit(fn ->
      if Process.alive?(pid), do: Process.exit(pid, :normal)
    end)

    pid
  end

  defp local_reset_message(offset_seconds) do
    local =
      DateTime.utc_now()
      |> DateTime.add(offset_seconds, :second)
      |> DateTime.to_naive()
      |> NaiveDateTime.truncate(:second)
      |> NaiveDateTime.to_erl()
      |> :calendar.universal_time_to_local_time()
      |> NaiveDateTime.from_erl!()

    "You’ve hit your usage limit. Try again at " <> Calendar.strftime(local, "%b %-d") <> "th, " <> Calendar.strftime(local, "%Y %-I:%M %p") <> "."
  end

  defp run_into_quota(pid, issue_id, identifier, message) do
    ref = make_ref()
    initial_state = :sys.get_state(pid)

    running_entry = %{
      pid: self(),
      ref: ref,
      identifier: identifier,
      retry_attempt: 1,
      session_id: "thread-quota-turn-quota",
      issue: %Issue{id: issue_id, identifier: identifier, state: "In Progress", dispatchable: true},
      started_at: DateTime.utc_now()
    }

    :sys.replace_state(pid, fn _ ->
      initial_state
      |> Map.put(:running, %{issue_id => running_entry})
      |> Map.put(:claimed, MapSet.new([issue_id]))
      |> Map.put(:retry_attempts, Map.delete(initial_state.retry_attempts, issue_id))
    end)

    send(
      pid,
      {:codex_worker_update, issue_id,
       %{
         event: :turn_ended_with_error,
         session_id: "thread-quota-turn-quota",
         reason: {:codex_account_quota_exhausted, %{code: "usageLimitExceeded", message: message}},
         timestamp: DateTime.utc_now()
       }}
    )

    send(pid, {:DOWN, ref, :process, self(), {%RuntimeError{message: "Agent run failed"}, []}})
    Process.sleep(50)
    :sys.get_state(pid)
  end

  defp exit_without_quota(pid, issue_id, identifier) do
    ref = make_ref()
    initial_state = :sys.get_state(pid)

    running_entry = %{
      pid: self(),
      ref: ref,
      identifier: identifier,
      retry_attempt: 1,
      issue: %Issue{id: issue_id, identifier: identifier, state: "In Progress", dispatchable: true},
      started_at: DateTime.utc_now()
    }

    :sys.replace_state(pid, fn _ ->
      initial_state
      |> Map.put(:running, %{issue_id => running_entry})
      |> Map.put(:claimed, MapSet.new([issue_id]))
      |> Map.put(:retry_attempts, Map.delete(initial_state.retry_attempts, issue_id))
    end)

    send(pid, {:DOWN, ref, :process, self(), :boom})
    Process.sleep(50)
    :sys.get_state(pid)
  end

  describe "orchestrator" do
    test "a quota failure pauses the issue until the announced reset instead of retrying within seconds" do
      pid = start_orchestrator(:QuotaPauseOrchestrator)
      two_hours = 2 * 60 * 60
      state = run_into_quota(pid, "issue-quota-orch", "MT-Q2", local_reset_message(two_hours))

      # Before the fix this retried after 1 s (continuation) or 10-20 s (failure backoff), and each
      # relaunch consumed one automatic launch-slot recovery.
      assert %{due_at_ms: due_at_ms, attempt: 1, error: error} = state.retry_attempts["issue-quota-orch"]
      remaining_ms = due_at_ms - System.monotonic_time(:millisecond)
      # Reset is announced to the minute; the pause adds a one-minute margin.
      assert remaining_ms >= two_hours * 1_000 - 61_000
      assert remaining_ms <= two_hours * 1_000 + 61_000
      assert error =~ "usageLimitExceeded"

      assert %{code: "usageLimitExceeded", identifier: "MT-Q2", resume_source: :reset_time} = Map.get(state, :codex_quota_pause)

      snapshot = Orchestrator.snapshot(Module.concat(__MODULE__, :QuotaPauseOrchestrator), 1_000)

      assert %{code: "usageLimitExceeded", issue_identifier: "MT-Q2", resume_source: "reset_time", paused_at: paused_at, resume_at: resume_at} =
               snapshot.codex_quota_pause

      assert {:ok, _, _} = DateTime.from_iso8601(paused_at)
      assert {:ok, _, _} = DateTime.from_iso8601(resume_at)

      # The state API (read by the Watcher) carries the pause, JSON-encodable.
      payload = SymphonyElixirWeb.Presenter.state_payload(Module.concat(__MODULE__, :QuotaPauseOrchestrator), 1_000)
      assert %{"codex_quota_pause" => %{"code" => "usageLimitExceeded", "issue_identifier" => "MT-Q2"}} = payload |> Jason.encode!() |> Jason.decode!()
    end

    test "while paused no other issue is dispatched, and dispatching resumes after the reset" do
      pid = start_orchestrator(:QuotaDispatchOrchestrator)
      state = run_into_quota(pid, "issue-quota-first", "MT-Q3", local_reset_message(3_600))

      other = %Issue{id: "issue-quota-other", identifier: "MT-Q4", title: "Other", state: "In Progress", dispatchable: true}
      refute Orchestrator.should_dispatch_issue_for_test(other, state)

      expired = Map.update!(state, :codex_quota_pause, &%{&1 | resume_at_ms: System.monotonic_time(:millisecond) - 1})
      assert Orchestrator.should_dispatch_issue_for_test(other, expired)
    end

    test "a retry of another issue that comes due during the pause waits for the reset without dispatching" do
      pid = start_orchestrator(:QuotaRetryOrchestrator)
      state = run_into_quota(pid, "issue-quota-holder", "MT-Q5", local_reset_message(3_600))
      other = %Issue{id: "issue-quota-waiting", identifier: "MT-Q6", title: "Waiting", state: "In Progress", dispatchable: true}

      state = Orchestrator.handle_retry_issue_lookup_for_test(other, state, other.id, 2, %{identifier: "MT-Q6"})

      refute Map.has_key?(state.running, other.id)
      assert %{attempt: 2, due_at_ms: due_at_ms, error: error} = state.retry_attempts[other.id]
      assert due_at_ms >= state.codex_quota_pause.resume_at_ms
      assert error =~ "paused"
    end

    test "a pause that is still active is not shortened by a later quota failure" do
      pid = start_orchestrator(:QuotaExtendOrchestrator)
      first = run_into_quota(pid, "issue-quota-a", "MT-Q7", local_reset_message(7_200))
      second = run_into_quota(pid, "issue-quota-b", "MT-Q8", "usage limit without a time")

      assert second.codex_quota_pause.paused_at == first.codex_quota_pause.paused_at
      assert second.codex_quota_pause.resume_at_ms == first.codex_quota_pause.resume_at_ms
    end

    test "a later announced reset extends the active pause, keeping the episode" do
      pid = start_orchestrator(:QuotaLaterResetOrchestrator)
      first = run_into_quota(pid, "issue-quota-c", "MT-Q9", local_reset_message(3_600))
      second = run_into_quota(pid, "issue-quota-d", "MT-Q10", local_reset_message(3 * 3_600))

      assert second.codex_quota_pause.paused_at == first.codex_quota_pause.paused_at
      assert second.codex_quota_pause.identifier == "MT-Q9"
      assert second.codex_quota_pause.resume_at_ms - first.codex_quota_pause.resume_at_ms >= 2 * 3_600_000 - 61_000
      assert DateTime.compare(second.codex_quota_pause.resume_at, first.codex_quota_pause.resume_at) == :gt

      # The state API reports the extended resume time under the same paused_at.
      snapshot = Orchestrator.snapshot(Module.concat(__MODULE__, :QuotaLaterResetOrchestrator), 1_000)
      assert snapshot.codex_quota_pause.resume_at == DateTime.to_iso8601(second.codex_quota_pause.resume_at)
    end

    test "an unconvertible reset year falls back to the default pause instead of crashing the orchestrator" do
      pid = start_orchestrator(:QuotaYearZeroOrchestrator)
      state = run_into_quota(pid, "issue-quota-year", "MT-Q11", "You’ve hit your usage limit. Try again at Jan 1st, 0000 1:00 PM.")

      assert Process.alive?(pid)
      assert %{resume_source: :default} = state.codex_quota_pause
      assert %{attempt: 1} = state.retry_attempts["issue-quota-year"]
    end

    test "the same issue hitting the quota on 3 consecutive launches is blocked instead of retried again" do
      pid = start_orchestrator(:QuotaCapOrchestrator)
      name = Module.concat(__MODULE__, :QuotaCapOrchestrator)

      # A reset that is always read as already passed: each pause is only the one-minute floor.
      passed = "You’ve hit your usage limit. Try again at 12:00 AM."

      for _ <- 1..2 do
        state = run_into_quota(pid, "issue-quota-cap", "MT-Q12", passed)
        assert %{attempt: 1} = state.retry_attempts["issue-quota-cap"]
        refute Map.has_key?(state.blocked, "issue-quota-cap")
      end

      state = run_into_quota(pid, "issue-quota-cap", "MT-Q12", passed)

      refute Map.has_key?(state.retry_attempts, "issue-quota-cap")
      assert %{error: error} = state.blocked["issue-quota-cap"]
      assert error =~ "usageLimitExceeded"
      assert error =~ "3 consecutive"
      # Blocked issues are claimed, so polling does not dispatch them either.
      assert MapSet.member?(state.claimed, "issue-quota-cap")

      # The state API (and through it the Watcher's Blocked status) shows why.
      assert [%{identifier: "MT-Q12", error: ^error}] = Orchestrator.snapshot(name, 1_000).blocked
    end

    test "a launch that does not hit the quota resets the consecutive count" do
      pid = start_orchestrator(:QuotaCapResetOrchestrator)
      message = "usage limit without a time"

      run_into_quota(pid, "issue-quota-reset", "MT-Q13", message)
      run_into_quota(pid, "issue-quota-reset", "MT-Q13", message)
      exit_without_quota(pid, "issue-quota-reset", "MT-Q13")
      run_into_quota(pid, "issue-quota-reset", "MT-Q13", message)
      state = run_into_quota(pid, "issue-quota-reset", "MT-Q13", message)

      refute Map.has_key?(state.blocked, "issue-quota-reset")
      assert %{} = state.retry_attempts["issue-quota-reset"]
    end
  end

  # Fixed JST (+09:00) conversion so the reset-time cases do not depend on the host time zone.
  @jst [
    local_to_utc: &__MODULE__.jst_to_utc/1,
    utc_to_local: &__MODULE__.utc_to_jst/1
  ]

  def jst_to_utc(naive), do: {:ok, naive |> NaiveDateTime.add(-9 * 3600) |> DateTime.from_naive!("Etc/UTC")}
  def utc_to_jst(utc), do: utc |> DateTime.to_naive() |> NaiveDateTime.add(9 * 3600)

  describe "reset time" do
    test "classifies only account-level quota codes, in either spelling" do
      assert {:ok, %{code: "usageLimitExceeded"}} = AccountQuota.classify(%{"codexErrorInfo" => "usageLimitExceeded", "message" => "m"})
      assert {:ok, %{code: "usageLimitExceeded"}} = AccountQuota.classify(%{"codex_error_info" => "usage_limit_exceeded", "message" => "m"})
      assert {:ok, %{code: "organizationSpendLimitExceeded"}} = AccountQuota.classify(%{"codexErrorInfo" => "organizationSpendLimitExceeded"})
      assert :error = AccountQuota.classify(%{"codexErrorInfo" => "rateLimitExceeded", "message" => "m"})
      assert :error = AccountQuota.classify(%{"codexErrorInfo" => "contextWindowExceeded"})
      assert :error = AccountQuota.classify(%{"codexErrorInfo" => %{"httpConnectionFailed" => %{}}})
      assert :error = AccountQuota.classify(%{"message" => "usageLimitExceeded"})
      assert :error = AccountQuota.classify(nil)
    end

    test "reads a same-day reset time in local time and adds a one-minute margin" do
      # 10:07:47 JST, as in AXL-61.
      now = ~U[2026-12-24 01:07:47Z]

      assert {resume, :reset_time} = AccountQuota.resume_at(%{code: "usageLimitExceeded", message: @limit_message}, now, @jst)
      assert resume == ~U[2026-12-24 03:27:00Z]
    end

    test "reads a reset on a later date" do
      now = ~U[2026-12-24 01:07:47Z]
      message = "You’ve hit your usage limit. Try again at Dec 27th, 2026 3:05 PM."

      assert {resume, :reset_time} = AccountQuota.resume_at(%{code: "usageLimitExceeded", message: message}, now, @jst)
      assert resume == ~U[2026-12-27 06:06:00Z]
    end

    test "falls back to the default pause when no reset time can be read" do
      now = ~U[2026-12-24 01:07:47Z]

      for message <- ["", "You’ve hit your usage limit.", "try again at 13:61 PM", "try again at Foo 3rd, 2026 1:00 PM"] do
        assert {resume, :default} = AccountQuota.resume_at(%{code: "usageLimitExceeded", message: message}, now, @jst)
        assert DateTime.diff(resume, now, :millisecond) == AccountQuota.default_pause_ms()
      end
    end

    test "keeps the pause between one minute and eight days" do
      now = ~U[2026-12-24 01:07:47Z]

      # The announced time already passed (clock skew): wait the minimum, not a day.
      assert {past, :reset_time} = AccountQuota.resume_at(%{code: "usageLimitExceeded", message: "try again at 9:00 AM."}, now, @jst)
      assert DateTime.diff(past, now, :millisecond) == 60_000

      assert {far, :reset_time} =
               AccountQuota.resume_at(%{code: "usageLimitExceeded", message: "try again at Dec 30th, 2027 1:00 PM."}, now, @jst)

      assert DateTime.diff(far, now, :millisecond) == 8 * 24 * 60 * 60_000
    end

    test "a reset year outside the current year ±1, or one the local-time conversion rejects, uses the default pause" do
      now = ~U[2026-12-24 01:07:47Z]
      quota = fn message -> %{code: "usageLimitExceeded", message: message} end

      # Host time-zone conversion (the orchestrator's path): year 0000 makes
      # :calendar.local_time_to_universal_time_dst/1 raise.
      for message <- [
            "try again at Jan 1st, 0000 1:00 PM.",
            "try again at Feb 29th, 1900 1:00 PM.",
            "try again at Mar 3rd, 1969 1:00 PM.",
            "try again at Jun 6th, 9999 11:59 PM.",
            "try again at Jan 5th, 2028 1:00 PM."
          ] do
        assert {resume, :default} = AccountQuota.resume_at(quota.(message), now), message
        assert DateTime.diff(resume, now, :millisecond) == AccountQuota.default_pause_ms()
        assert {_resume, :default} = AccountQuota.resume_at(quota.(message), now, @jst)
      end

      # Any other failure of the conversion is a default pause too, never an exception.
      raising = [local_to_utc: fn _ -> raise ArgumentError, "boom" end, utc_to_local: &__MODULE__.utc_to_jst/1]
      assert {_resume, :default} = AccountQuota.resume_at(quota.(@limit_message), now, raising)
      failing_now = [utc_to_local: fn _ -> raise ArgumentError, "boom" end]
      assert {_resume, :default} = AccountQuota.resume_at(quota.(@limit_message), now, failing_now)
    end
  end
end

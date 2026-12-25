defmodule SymphonyElixir.CodexQuotaPersistenceTest do
  # The Codex account-quota pause and the per-issue strike counts survive an orchestrator restart
  # through `<dir>/<instance>.json`; an operator lifts a pause early with `<dir>/<instance>.lift.json`.
  use SymphonyElixir.TestSupport

  @instance "quota-test"
  @eight_days_ms 8 * 24 * 60 * 60_000
  @passed_reset "You’ve hit your usage limit. Try again at 12:00 AM."

  setup do
    root = Path.join(System.tmp_dir!(), "symphony-quota-persist-#{System.unique_integer([:positive])}")
    dir = Path.join(root, "codex-quota")
    previous_memory_issues = Application.get_env(:symphony_elixir, :memory_tracker_issues)

    write_workflow_file!(Workflow.workflow_file_path(),
      tracker_kind: "memory",
      workspace_root: Path.join(root, "workspaces"),
      poll_interval_ms: 3_600_000
    )

    Application.put_env(:symphony_elixir, :memory_tracker_issues, [])

    on_exit(fn ->
      if previous_memory_issues == nil,
        do: Application.delete_env(:symphony_elixir, :memory_tracker_issues),
        else: Application.put_env(:symphony_elixir, :memory_tracker_issues, previous_memory_issues)

      File.chmod(Path.join(dir, "#{@instance}.json"), 0o600)
      File.rm_rf(root)
    end)

    %{dir: dir, state_file: Path.join(dir, "#{@instance}.json"), lift_file: Path.join(dir, "#{@instance}.lift.json")}
  end

  defp start_orchestrator(dir, name) do
    full_name = Module.concat(__MODULE__, name)
    {:ok, pid} = Orchestrator.start_link(name: full_name, codex_quota_store: %{dir: dir, instance: @instance})
    # Let the startup tick (first poll cycle) run.
    Process.sleep(50)

    on_exit(fn ->
      if Process.alive?(pid), do: Process.exit(pid, :normal)
    end)

    {pid, full_name}
  end

  defp stop_orchestrator(pid) do
    ref = Process.monitor(pid)
    Process.unlink(pid)
    Process.exit(pid, :kill)
    assert_receive {:DOWN, ^ref, :process, ^pid, _reason}, 1_000
  end

  defp tick(pid) do
    send(pid, :tick)
    Process.sleep(100)
    :sys.get_state(pid)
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
      |> Map.put(:claimed, MapSet.put(initial_state.claimed, issue_id))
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

  defp iso(%DateTime{} = dt), do: dt |> DateTime.truncate(:second) |> DateTime.to_iso8601()

  defp write_state_file!(path, pause, strikes) do
    File.mkdir_p!(Path.dirname(path))

    File.write!(
      path,
      Jason.encode!(%{
        "version" => 1,
        "instance" => @instance,
        "updated_at" => iso(DateTime.utc_now()),
        "pause" => pause,
        "strikes" => strikes,
        "last_lift" => nil
      })
    )

    File.chmod!(path, 0o600)
  end

  defp pause_fixture(resume_at, paused_at \\ DateTime.add(DateTime.utc_now(), -600, :second)) do
    %{
      "code" => "usageLimitExceeded",
      "message" => "You’ve hit your usage limit. Try again at 3:05 PM.",
      "issue_id" => "issue-restored",
      "identifier" => "MT-R1",
      "paused_at" => iso(paused_at),
      "resume_at" => iso(resume_at),
      "resume_source" => "reset_time"
    }
  end

  defp read_state_file!(path), do: path |> File.read!() |> Jason.decode!()
  defp mode(path), do: Bitwise.band(File.stat!(path).mode, 0o777)

  # Exactly what ~/.config/axiom/codex-quota.mjs writes: milliseconds ISO (".000Z"), trailing newline.
  defp write_lift_file!(path, lifted_at, reason \\ "operator reset the quota") do
    lifted_at = lifted_at |> DateTime.truncate(:second) |> Map.put(:microsecond, {0, 3}) |> DateTime.to_iso8601()
    File.mkdir_p!(Path.dirname(path))
    File.write!(path, Jason.encode!(%{"version" => 1, "lifted_at" => lifted_at, "reason" => reason, "by" => "operator"}) <> "\n")
  end

  describe "persistence across a restart" do
    test "an active pause is written to the state file and restored by a restarted orchestrator", %{dir: dir, state_file: state_file} do
      {pid, _name} = start_orchestrator(dir, :PersistFirst)
      first = run_into_quota(pid, "issue-persist", "MT-P1", local_reset_message(2 * 3_600))
      pause = first.codex_quota_pause
      assert %{resume_source: :reset_time} = pause

      assert %{"pause" => %{"identifier" => "MT-P1", "issue_id" => "issue-persist", "resume_at" => resume_at, "paused_at" => paused_at}} =
               read_state_file!(state_file)

      assert resume_at == DateTime.to_iso8601(pause.resume_at)
      assert paused_at == DateTime.to_iso8601(pause.paused_at)

      stop_orchestrator(pid)
      {pid2, name2} = start_orchestrator(dir, :PersistSecond)
      restored = :sys.get_state(pid2)

      assert %{code: "usageLimitExceeded", identifier: "MT-P1", resume_source: :reset_time} = restored.codex_quota_pause
      assert restored.codex_quota_pause.resume_at == pause.resume_at
      assert restored.codex_quota_pause.paused_at == pause.paused_at
      # The monotonic deadline is rebuilt from the wall-clock resume_at.
      remaining_ms = restored.codex_quota_pause.resume_at_ms - System.monotonic_time(:millisecond)
      assert_in_delta remaining_ms, DateTime.diff(pause.resume_at, DateTime.utc_now(), :millisecond), 5_000

      other = %Issue{id: "issue-other", identifier: "MT-P2", title: "Other", state: "In Progress", dispatchable: true}
      refute Orchestrator.should_dispatch_issue_for_test(other, restored)

      # Same paused_at/resume_at in the state API, so the Watcher's codex_quota_paused row (keyed by
      # service + pausedAt + resumeAt) is not duplicated by the restart.
      snapshot = Orchestrator.snapshot(name2, 1_000)

      assert %{paused_at: ^paused_at, resume_at: ^resume_at, issue_identifier: "MT-P1", resume_source: "reset_time"} =
               snapshot.codex_quota_pause
    end

    test "strike counts survive a restart, so the third consecutive quota ending still blocks the issue", %{dir: dir, state_file: state_file} do
      {pid, _} = start_orchestrator(dir, :StrikesFirst)

      for _ <- 1..2 do
        state = run_into_quota(pid, "issue-strikes", "MT-S1", @passed_reset)
        refute Map.has_key?(state.blocked, "issue-strikes")
      end

      assert %{"strikes" => %{"issue-strikes" => 2}} = read_state_file!(state_file)

      stop_orchestrator(pid)
      {pid2, _} = start_orchestrator(dir, :StrikesSecond)
      assert %{"issue-strikes" => 2} = :sys.get_state(pid2).codex_quota_strikes

      state = run_into_quota(pid2, "issue-strikes", "MT-S1", @passed_reset)
      assert %{error: error} = state.blocked["issue-strikes"]
      assert error =~ "3 consecutive"
    end

    test "a blocked issue keeps its strikes, so after a restart its first quota ending re-blocks it", %{dir: dir, state_file: state_file} do
      {pid, _} = start_orchestrator(dir, :BlockKeep)
      for _ <- 1..3, do: run_into_quota(pid, "issue-bk", "MT-B1", @passed_reset)

      state = :sys.get_state(pid)
      assert %{error: error} = state.blocked["issue-bk"]
      assert error =~ "3 consecutive"
      assert state.codex_quota_strikes == %{"issue-bk" => 3}
      assert %{"strikes" => %{"issue-bk" => 3}} = read_state_file!(state_file)

      # The block itself is in memory only: a restart forgets it, the strikes come back.
      stop_orchestrator(pid)
      {pid2, _} = start_orchestrator(dir, :BlockKeepRestart)
      restarted = :sys.get_state(pid2)
      refute Map.has_key?(restarted.blocked, "issue-bk")
      assert restarted.codex_quota_strikes == %{"issue-bk" => 3}

      state = run_into_quota(pid2, "issue-bk", "MT-B1", @passed_reset)
      assert %{error: error} = state.blocked["issue-bk"]
      assert error =~ "4 consecutive"
      refute Map.has_key?(state.retry_attempts, "issue-bk")
    end

    test "releasing a block (issue moved out of the active states) still clears its strikes", %{dir: dir, state_file: state_file} do
      {pid, _} = start_orchestrator(dir, :BlockRelease)
      for _ <- 1..3, do: run_into_quota(pid, "issue-br", "MT-B2", @passed_reset)
      assert Map.has_key?(:sys.get_state(pid).blocked, "issue-br")

      moved = %Issue{id: "issue-br", identifier: "MT-B2", title: "Moved", state: "Backlog", dispatchable: true}

      :sys.replace_state(pid, fn state ->
        Orchestrator.reconcile_blocked_issue_states_for_test([moved], state)
      end)

      state = :sys.get_state(pid)
      refute Map.has_key?(state.blocked, "issue-br")
      assert state.codex_quota_strikes == %{}
      assert %{"strikes" => strikes} = read_state_file!(state_file)
      assert strikes == %{}
    end

    for {label, issue_state} <- [
          {"moved out of the active states", "Backlog"},
          {"moved to a terminal state", "Done"}
        ] do
      @running_issue_state issue_state
      test "stopping a running issue #{label} clears its strikes", %{dir: dir, state_file: state_file} do
        {pid, _} = start_orchestrator(dir, Module.concat(:StopRunning, @running_issue_state))
        for _ <- 1..2, do: run_into_quota(pid, "issue-run", "MT-RN", @passed_reset)
        assert :sys.get_state(pid).codex_quota_strikes == %{"issue-run" => 2}

        # The retry launched the issue again and it is running now (the agent stops when killed).
        agent = spawn(fn -> receive do: (:never -> :ok) end)
        ref = Process.monitor(agent)

        :sys.replace_state(pid, fn state ->
          entry = %{
            pid: agent,
            ref: ref,
            identifier: "MT-RN",
            retry_attempt: 2,
            issue: %Issue{id: "issue-run", identifier: "MT-RN", state: "In Progress", dispatchable: true},
            started_at: DateTime.utc_now()
          }

          %{
            state
            | running: Map.put(state.running, "issue-run", entry),
              claimed: MapSet.put(state.claimed, "issue-run"),
              retry_attempts: Map.delete(state.retry_attempts, "issue-run")
          }
        end)

        moved = %Issue{
          id: "issue-run",
          identifier: "MT-RN",
          title: "Moved",
          state: @running_issue_state,
          dispatchable: true
        }

        :sys.replace_state(pid, fn state -> Orchestrator.reconcile_issue_states_for_test([moved], state) end)

        state = :sys.get_state(pid)
        refute Map.has_key?(state.running, "issue-run")
        refute Process.alive?(agent)
        assert state.codex_quota_strikes == %{}
        assert %{"strikes" => strikes} = read_state_file!(state_file)
        assert strikes == %{}
      end
    end

    test "a non-quota ending still resets the strikes of an issue", %{dir: dir} do
      {pid, _} = start_orchestrator(dir, :StrikeReset)
      run_into_quota(pid, "issue-sr", "MT-S9", @passed_reset)
      assert :sys.get_state(pid).codex_quota_strikes == %{"issue-sr" => 1}

      ref = make_ref()

      :sys.replace_state(pid, fn state ->
        entry = %{
          pid: self(),
          ref: ref,
          identifier: "MT-S9",
          retry_attempt: 1,
          issue: %Issue{id: "issue-sr", identifier: "MT-S9", state: "In Progress", dispatchable: true},
          started_at: DateTime.utc_now()
        }

        %{state | running: Map.put(state.running, "issue-sr", entry), retry_attempts: Map.delete(state.retry_attempts, "issue-sr")}
      end)

      send(pid, {:DOWN, ref, :process, self(), :boom})
      Process.sleep(50)
      assert :sys.get_state(pid).codex_quota_strikes == %{}
    end

    test "an expired resume_at is ignored, but its strikes are kept", %{dir: dir, state_file: state_file} do
      past = DateTime.add(DateTime.utc_now(), -60, :second)
      write_state_file!(state_file, pause_fixture(past, DateTime.add(past, -3_600, :second)), %{"issue-old" => 2})

      {pid, name} = start_orchestrator(dir, :Expired)
      state = :sys.get_state(pid)

      assert state.codex_quota_pause == nil
      assert state.codex_quota_strikes == %{"issue-old" => 2}
      assert Orchestrator.snapshot(name, 1_000).codex_quota_pause == nil
      # The ended pause is removed from the file right away.
      assert %{"pause" => nil, "strikes" => %{"issue-old" => 2}} = read_state_file!(state_file)
    end

    test "a resume_at further than eight days ahead is clamped to eight days", %{dir: dir, state_file: state_file} do
      nine_days = DateTime.add(DateTime.utc_now(), 9 * 24 * 3_600, :second)
      write_state_file!(state_file, pause_fixture(nine_days), %{})

      {pid, _} = start_orchestrator(dir, :Clamp)
      state = :sys.get_state(pid)

      assert %{resume_at: resume_at, resume_at_ms: resume_at_ms} = state.codex_quota_pause
      assert resume_at_ms - System.monotonic_time(:millisecond) <= @eight_days_ms
      assert resume_at_ms - System.monotonic_time(:millisecond) > @eight_days_ms - 60_000
      assert DateTime.diff(resume_at, DateTime.utc_now(), :millisecond) <= @eight_days_ms
      assert DateTime.diff(resume_at, DateTime.utc_now(), :millisecond) > @eight_days_ms - 60_000

      # The clamp is written back at once, so it does not slide forward with every restart.
      assert %{"pause" => %{"resume_at" => persisted}} = read_state_file!(state_file)
      assert persisted == DateTime.to_iso8601(resume_at)

      stop_orchestrator(pid)
      Process.sleep(1_100)
      {pid2, _} = start_orchestrator(dir, :ClampRestart)
      assert :sys.get_state(pid2).codex_quota_pause.resume_at == resume_at
    end

    test "a paused_at in the future (wall clock stepped back) is capped at now and written back", %{
      dir: dir,
      state_file: state_file,
      lift_file: lift_file
    } do
      future_start = DateTime.add(DateTime.utc_now(), 2 * 3_600, :second)
      write_state_file!(state_file, pause_fixture(DateTime.add(future_start, 3_600, :second), future_start), %{"issue-restored" => 1})

      {pid, _} = start_orchestrator(dir, :ClockBack)
      %{paused_at: paused_at} = :sys.get_state(pid).codex_quota_pause
      assert DateTime.compare(paused_at, DateTime.utc_now()) != :gt
      assert DateTime.diff(DateTime.utc_now(), paused_at, :second) < 5
      assert %{"pause" => %{"paused_at" => persisted}} = read_state_file!(state_file)
      assert persisted == DateTime.to_iso8601(paused_at)

      # A lift written now is no longer judged stale against the future paused_at.
      Process.sleep(1_100)
      write_lift_file!(lift_file, DateTime.utc_now())
      state = tick(pid)
      assert state.codex_quota_pause == nil
      assert state.codex_quota_strikes == %{"issue-restored" => 1}
    end
  end

  describe "unreadable state" do
    for {label, setup_fun} <- [
          {"corrupt JSON", :corrupt},
          {"a malformed pause", :malformed},
          {"a file without read permission", :unreadable},
          {"a symlink", :symlink},
          {"an oversized file", :oversized},
          {"a FIFO", :fifo}
        ] do
      @setup_fun setup_fun
      test "#{label} starts unpaused with a warning and the store error in the state API", %{dir: dir, state_file: state_file} do
        File.mkdir_p!(dir)

        case @setup_fun do
          :corrupt ->
            File.write!(state_file, "{\"version\": 1, \"pause\": ")

          :malformed ->
            future = DateTime.add(DateTime.utc_now(), 3_600, :second)
            write_state_file!(state_file, Map.put(pause_fixture(future), "resume_at", "not a time"), %{})

          :unreadable ->
            write_state_file!(state_file, pause_fixture(DateTime.add(DateTime.utc_now(), 3_600, :second)), %{"issue-x" => 1})
            File.chmod!(state_file, 0o000)

          :symlink ->
            target = Path.join(dir, "elsewhere.json")
            write_state_file!(target, pause_fixture(DateTime.add(DateTime.utc_now(), 3_600, :second)), %{})
            File.ln_s!(target, state_file)

          :oversized ->
            # Valid content, padded past the 256 KiB read limit.
            future = DateTime.add(DateTime.utc_now(), 3_600, :second)
            write_state_file!(state_file, Map.put(pause_fixture(future), "message", String.duplicate("x", 300 * 1024)), %{})

          :fifo ->
            # Never opened: reading a FIFO without a writer would block the orchestrator's init.
            {_, 0} = System.cmd("mkfifo", ["-m", "0600", state_file])
        end

        log =
          capture_log(fn ->
            {pid, name} = start_orchestrator(dir, Module.concat(:Unreadable, Atom.to_string(@setup_fun)))
            state = :sys.get_state(pid)
            assert Process.alive?(pid)
            assert state.codex_quota_pause == nil
            assert state.codex_quota_strikes == %{}

            snapshot = Orchestrator.snapshot(name, 1_000)
            assert snapshot.codex_quota_pause == nil
            assert is_binary(snapshot.codex_quota_store_error)

            payload = SymphonyElixirWeb.Presenter.state_payload(name, 1_000) |> Jason.encode!() |> Jason.decode!()
            assert is_binary(payload["codex_quota_store_error"])
          end)

        assert log =~ "[warning]"
        assert log =~ "Codex quota state"
      end
    end
  end

  describe "operator lift" do
    test "a lift newer than the pause clears it, keeps the strikes and is consumed", %{dir: dir, state_file: state_file, lift_file: lift_file} do
      future = DateTime.add(DateTime.utc_now(), 3 * 3_600, :second)
      write_state_file!(state_file, pause_fixture(future), %{"issue-restored" => 2, "issue-b" => 1})

      {pid, name} = start_orchestrator(dir, :Lift)
      assert %{identifier: "MT-R1"} = :sys.get_state(pid).codex_quota_pause

      write_lift_file!(lift_file, DateTime.utc_now(), "user reset the Codex quota")

      log = capture_log(fn -> send(self(), {:state, tick(pid)}) end)
      assert_received {:state, state}

      assert state.codex_quota_pause == nil
      assert state.codex_quota_strikes == %{"issue-restored" => 2, "issue-b" => 1}
      refute File.exists?(lift_file)
      assert log =~ "lifted"

      assert %{"pause" => nil, "strikes" => %{"issue-restored" => 2, "issue-b" => 1}, "last_lift" => %{"outcome" => "lifted", "reason" => "user reset the Codex quota"}} =
               read_state_file!(state_file)

      snapshot = Orchestrator.snapshot(name, 1_000)
      assert snapshot.codex_quota_pause == nil
      assert %{outcome: "lifted", lifted_at: _} = snapshot.codex_quota_last_lift

      other = %Issue{id: "issue-other", identifier: "MT-P2", title: "Other", state: "In Progress", dispatchable: true}
      assert Orchestrator.should_dispatch_issue_for_test(other, state)

      # The kept strikes still count: the next quota ending of that issue is its third in a row.
      state = run_into_quota(pid, "issue-restored", "MT-R1", @passed_reset)
      assert %{error: error} = state.blocked["issue-restored"]
      assert error =~ "3 consecutive"

      # A restart after the lift does not bring the lifted pause back.
      stop_orchestrator(pid)
      {pid2, _} = start_orchestrator(dir, :LiftRestart)
      restored = :sys.get_state(pid2)
      assert %{identifier: "MT-R1", paused_at: paused_at} = restored.codex_quota_pause
      assert DateTime.diff(DateTime.utc_now(), paused_at, :second) < 60
    end

    test "a lift older than the current pause is ignored and consumed", %{dir: dir, state_file: state_file, lift_file: lift_file} do
      future = DateTime.add(DateTime.utc_now(), 3_600, :second)
      write_state_file!(state_file, pause_fixture(future), %{"issue-restored" => 1})
      {pid, _} = start_orchestrator(dir, :StaleLift)

      write_lift_file!(lift_file, DateTime.add(DateTime.utc_now(), -3_600, :second))
      state = tick(pid)

      assert %{identifier: "MT-R1"} = state.codex_quota_pause
      refute File.exists?(lift_file)
      assert %{"last_lift" => %{"outcome" => "stale"}, "pause" => %{"identifier" => "MT-R1"}} = read_state_file!(state_file)
    end

    test "a lift is not judged stale when the wall clock stepped back after the pause began", %{dir: dir, lift_file: lift_file} do
      {pid, _} = start_orchestrator(dir, :LiftClockBack)
      state = run_into_quota(pid, "issue-cb", "MT-C1", local_reset_message(2 * 3_600))
      assert %{paused_at: paused_at} = state.codex_quota_pause

      # Same pause, but the wall clock has since been stepped back by two hours: paused_at now
      # lies in the future of every wall-clock time the operator's script can write.
      :sys.replace_state(pid, fn state ->
        %{state | codex_quota_pause: %{state.codex_quota_pause | paused_at: DateTime.add(paused_at, 2 * 3_600, :second)}}
      end)

      Process.sleep(1_100)
      write_lift_file!(lift_file, DateTime.utc_now())
      state = tick(pid)
      assert state.codex_quota_pause == nil
      assert %{"outcome" => "lifted"} = state.codex_quota_last_lift
    end

    for {label, kind} <- [{"invalid JSON", :corrupt}, {"a symlink", :symlink}, {"a lift without lifted_at", :no_time}] do
      @lift_kind kind
      test "a lift file that is #{label} is rejected, consumed and keeps the pause", %{dir: dir, state_file: state_file, lift_file: lift_file} do
        write_state_file!(state_file, pause_fixture(DateTime.add(DateTime.utc_now(), 3_600, :second)), %{"issue-restored" => 1})
        {pid, _} = start_orchestrator(dir, Module.concat(:BadLift, Atom.to_string(@lift_kind)))
        target = Path.join(dir, "lift-target.json")

        case @lift_kind do
          :corrupt ->
            File.write!(lift_file, "{\"lifted_at\": ")

          :symlink ->
            write_lift_file!(target, DateTime.add(DateTime.utc_now(), 60, :second))
            File.ln_s!(target, lift_file)

          :no_time ->
            File.write!(lift_file, Jason.encode!(%{"version" => 1, "reason" => "x"}))
        end

        log = capture_log(fn -> send(self(), {:state, tick(pid)}) end)
        assert_received {:state, state}

        assert %{identifier: "MT-R1"} = state.codex_quota_pause
        assert state.codex_quota_strikes == %{"issue-restored" => 1}
        assert {:error, :enoent} = File.lstat(lift_file)
        assert log =~ "Codex quota lift request ignored"
        assert %{"last_lift" => %{"outcome" => "invalid"}, "pause" => %{"identifier" => "MT-R1"}} = read_state_file!(state_file)
        # Only the symlink is removed, never what it points to.
        if @lift_kind == :symlink, do: assert(File.exists?(target))
      end
    end

    test "a lift releases a retry that was waiting for the reset instead of leaving it until resume_at", %{dir: dir, lift_file: lift_file} do
      {pid, _} = start_orchestrator(dir, :LiftRetry)
      state = run_into_quota(pid, "issue-waiting", "MT-W1", local_reset_message(2 * 3_600))
      assert %{due_at_ms: due_at_ms} = state.retry_attempts["issue-waiting"]
      assert due_at_ms - System.monotonic_time(:millisecond) > 3_600_000

      write_lift_file!(lift_file, DateTime.add(DateTime.utc_now(), 1, :second))
      state = tick(pid)

      assert state.codex_quota_pause == nil
      # The retry fired right away (the memory tracker no longer has the issue, so it was released).
      refute Map.has_key?(state.retry_attempts, "issue-waiting")
    end
  end

  describe "state file" do
    test "is replaced atomically (temp file + rename) with mode 0600", %{dir: dir, state_file: state_file} do
      File.mkdir_p!(dir)
      # A pre-existing world-readable file is replaced, not rewritten in place.
      write_state_file!(state_file, nil, %{})
      File.chmod!(state_file, 0o644)
      inode_before = File.stat!(state_file).inode

      {pid, _} = start_orchestrator(dir, :Atomic)
      run_into_quota(pid, "issue-atomic", "MT-A1", @passed_reset)

      assert mode(state_file) == 0o600
      inode_first = File.stat!(state_file).inode
      assert inode_first != inode_before

      run_into_quota(pid, "issue-atomic", "MT-A1", @passed_reset)
      assert mode(state_file) == 0o600
      assert File.stat!(state_file).inode != inode_first
      assert %{"strikes" => %{"issue-atomic" => 2}} = read_state_file!(state_file)

      # No temporary files are left behind.
      assert File.ls!(dir) |> Enum.sort() == ["#{@instance}.json"]
    end

    test "a store directory that does not exist yet is created with mode 0700", %{dir: dir, state_file: state_file} do
      refute File.exists?(dir)
      {pid, _} = start_orchestrator(dir, :CreateDir)
      run_into_quota(pid, "issue-dir", "MT-D1", @passed_reset)

      assert mode(dir) == 0o700
      assert mode(state_file) == 0o600
    end

    test "a failed write keeps the pause enforced in memory and reports the store error", %{dir: dir} do
      # The store path is a regular file, so the directory cannot be used.
      File.mkdir_p!(Path.dirname(dir))
      File.write!(dir, "not a directory")

      log =
        capture_log(fn ->
          {pid, name} = start_orchestrator(dir, :WriteFails)
          state = run_into_quota(pid, "issue-wf", "MT-F1", local_reset_message(3_600))
          assert Process.alive?(pid)
          assert %{identifier: "MT-F1"} = state.codex_quota_pause
          assert Orchestrator.snapshot(name, 1_000).codex_quota_store_error =~ "persist failed"
        end)

      assert log =~ "could not be persisted"
    end
  end

  describe "configuration from the environment" do
    test "AXIOM_CODEX_QUOTA_STATE_DIR with AXIOM_SERVICE selects <dir>/<service>.json", %{dir: dir, state_file: state_file} do
      previous = {System.get_env("AXIOM_CODEX_QUOTA_STATE_DIR"), System.get_env("AXIOM_SERVICE")}
      System.put_env("AXIOM_CODEX_QUOTA_STATE_DIR", dir)
      System.put_env("AXIOM_SERVICE", @instance)

      on_exit(fn ->
        restore_env("AXIOM_CODEX_QUOTA_STATE_DIR", elem(previous, 0))
        restore_env("AXIOM_SERVICE", elem(previous, 1))
      end)

      write_state_file!(state_file, pause_fixture(DateTime.add(DateTime.utc_now(), 3_600, :second)), %{"issue-env" => 1})
      {:ok, pid} = Orchestrator.start_link(name: Module.concat(__MODULE__, :FromEnv))
      on_exit(fn -> if Process.alive?(pid), do: Process.exit(pid, :normal) end)

      state = :sys.get_state(pid)
      assert %{identifier: "MT-R1"} = state.codex_quota_pause
      assert state.codex_quota_strikes == %{"issue-env" => 1}
    end

    test "a state directory without a valid instance name disables the store with a reported error", %{dir: dir} do
      previous = {System.get_env("AXIOM_CODEX_QUOTA_STATE_DIR"), System.get_env("AXIOM_SERVICE")}
      System.put_env("AXIOM_CODEX_QUOTA_STATE_DIR", dir)
      System.put_env("AXIOM_SERVICE", "../escape")

      on_exit(fn ->
        restore_env("AXIOM_CODEX_QUOTA_STATE_DIR", elem(previous, 0))
        restore_env("AXIOM_SERVICE", elem(previous, 1))
      end)

      log =
        capture_log(fn ->
          {:ok, pid} = Orchestrator.start_link(name: Module.concat(__MODULE__, :BadInstance))
          on_exit(fn -> if Process.alive?(pid), do: Process.exit(pid, :normal) end)
          state = :sys.get_state(pid)
          assert state.codex_quota_store == nil
          assert state.codex_quota_store_error =~ "store disabled"
        end)

      assert log =~ "Codex quota state store disabled"
      refute File.exists?(dir)
    end
  end
end

defmodule SymphonyElixir.RunIdTest do
  use SymphonyElixir.TestSupport

  @issue %Issue{id: "run-id", identifier: "RUN-1", title: "Hook identity", state: "In Progress", labels: [], dispatchable: true}

  setup do
    root = Path.dirname(Workflow.workflow_file_path())
    codex = Path.join(root, "codex")

    File.write!(codex, ~S"""
    #!/bin/sh
    read -r init
    echo '{"id":1,"result":{}}'
    read -r initialized
    read -r thread
    echo '{"id":2,"result":{"thread":{"id":"thread-1"}}}'
    read -r turn
    echo '{"id":3,"result":{"turn":{"id":"turn-1"}}}'
    while [ ! -f finish ] && [ -f ids ]; do sleep 0.02; done
    echo '{"method":"turn/completed"}'
    """)

    Application.put_env(:symphony_elixir, :memory_tracker_issues, [@issue])

    write_workflow_file!(Workflow.workflow_file_path(),
      workspace_root: Path.join(root, "workspaces"),
      tracker_kind: "memory",
      max_turns: 1,
      hook_before_run: ~S(echo "before $SYMPHONY_RUN_ID" >> ids),
      hook_after_run: ~S(echo "after $SYMPHONY_RUN_ID" >> ids && sh -c 'echo "submit $SYMPHONY_RUN_ID" >> ids' submit),
      codex_command: "sh #{codex}"
    )

    %{
      state: %Orchestrator.State{
        max_concurrent_agents: 1,
        task_supervisor: start_supervised!(Task.Supervisor),
        codex_totals: %{input_tokens: 0, output_tokens: 0, total_tokens: 0, seconds_running: 0}
      }
    }
  end

  test "normal completion passes the running entry ID to before_run, after_run and submit", %{state: state} do
    {_, entry} = dispatch(state)
    finish(entry)
    assert hooks(entry) == trace(entry.run_id)
  end

  test "delegated after_run receives the stopped run ID", %{state: state} do
    {_, entry} = stop_run(state)
    assert hooks(entry) == trace(entry.run_id)
  end

  test "a late hook from A retains A's ID during run B on the same issue", %{state: state} do
    {released, a} = stop_run(state)
    {_, b} = dispatch(released)
    refute a.run_id == b.run_id
    Process.put(:symphony_run_id, b.run_id)
    assert :ok = Workspace.run_after_run_hook(a.workspace_path, @issue, nil, a.run_id)
    late = trace(a.run_id) <> "before #{b.run_id}\nafter #{a.run_id}\nsubmit #{a.run_id}\n"
    assert hooks(b) == late

    assert :ok = Workspace.run_after_run_hook(b.workspace_path, @issue)
    b_hooks = "after #{b.run_id}\nsubmit #{b.run_id}\n"
    assert hooks(b) == late <> b_hooks
    finish(b)
    assert hooks(b) == late <> b_hooks <> b_hooks
  end

  defp dispatch(state) do
    state = Orchestrator.handle_retry_issue_lookup_for_test(@issue, state, @issue.id, 1, %{})
    assert_receive {:worker_runtime_info, "run-id", _} = message, 2000
    {:noreply, state} = Orchestrator.handle_info(message, state)
    entry = Map.fetch!(state.running, @issue.id)
    assert_receive {:codex_worker_update, "run-id", %{event: :session_started}}, 2000
    assert entry.run_id =~ ~r/^[0-9a-f]{32}$/
    {state, entry}
  end

  defp stop_run(state) do
    {running, entry} = dispatch(state)
    stopped = Orchestrator.reconcile_issue_states_for_test([%{@issue | state: "In Review"}], running)
    assert [{ref, "run-id"}] = Map.to_list(stopped.hand_off_hooks)
    assert_receive {:DOWN, ^ref, :process, _, :normal} = down, 2000
    {:noreply, released} = Orchestrator.handle_info(down, stopped)
    {released, entry}
  end

  defp finish(%{ref: ref, workspace_path: path}) do
    File.touch!(Path.join(path, "finish"))
    assert_receive {:DOWN, ^ref, :process, _, :normal}, 2000
  end

  defp hooks(entry), do: File.read!(Path.join(entry.workspace_path, "ids"))
  defp trace(id), do: "before #{id}\nafter #{id}\nsubmit #{id}\n"
end

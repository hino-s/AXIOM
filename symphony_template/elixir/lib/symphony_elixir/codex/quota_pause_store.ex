defmodule SymphonyElixir.Codex.QuotaPauseStore do
  @moduledoc """
  Persists the Codex account-quota pause and the per-issue strike counts of one Symphony instance
  in `<dir>/<instance>.json`, and reads the operator's early-lift request `<dir>/<instance>.lift.json`.

  The directory (`AXIOM_CODEX_QUOTA_STATE_DIR`) lies outside everything the Codex sandbox can write
  (workspace, /tmp, tmpdir), so neither the agent nor candidate code can create, extend or lift a
  pause through it; the lift file is written by the operator's `codex-quota.mjs lift`.

  Failure policy: a state file that cannot be read or does not validate is reported and treated as
  "no pause, no strikes". The cost of that is bounded (one launch that hits the quota and pauses
  again); refusing to start or staying paused on an unreadable file could hold dispatch for up to
  eight days with no way to lift it.

  Writes go to a temporary file in the same directory (mode 0600, fsynced) that is renamed over
  the state file, so a crash never leaves a half-written state file.

  On restore the orchestrator caps a `paused_at` that lies in the future (wall clock stepped back)
  at the current time, clamps `resume_at` to eight days and writes the result back at once, so the
  clamp does not slide forward with every restart. While running, a lift is compared against the
  earlier of `paused_at` and the pause start derived from the monotonic clock.

  Known limits:

    * Blocked issues are held in memory only; a restart forgets the block. Mitigation: a blocked
      issue keeps its strike count, so after a restart its first quota ending blocks it again
      instead of costing three more launches. The strikes are cleared when the issue leaves the
      active states (or becomes unroutable or invisible) while Symphony sees it, blocked or
      running, when a running launch is restarted after a stall, and when a launch ends without
      the quota error. An issue the operator moved out of and back into an active
      state while Symphony was down keeps its strikes too (Symphony never saw the move).
    * The Watcher's `pausedUntil` (watcher/src/domain/ops-alerts.ts) comes from the journalled
      `resumeAt`; after an early lift it keeps suppressing stall alerts for the task until the old
      resume time. No `codex_quota_lifted` journal event exists yet.
    * `paused_at` and `lifted_at` have about one second of precision: a lift written in the same
      second as the pause began counts as newer and lifts it.
    * `AXIOM_CODEX_QUOTA_STATE_DIR` must be an absolute path (otherwise the store is disabled and
      the error reported) and must equal the directory `codex-quota.mjs` uses (the same variable,
      else its default `~/.config/axiom/state/codex-quota`); otherwise `lift` writes where Symphony
      never looks and always times out.
  """

  require Logger

  @version 1
  @max_state_bytes 256 * 1024
  @max_lift_bytes 4 * 1024
  @max_reason_bytes 500
  @max_message_bytes 500
  @max_strike_entries 1_000
  @instance_pattern ~r/\A[A-Za-z0-9][A-Za-z0-9._-]{0,63}\z/

  @type t :: %{dir: String.t(), instance: String.t()}
  @type persisted_pause :: %{
          code: String.t(),
          message: String.t(),
          issue_id: String.t(),
          identifier: String.t(),
          paused_at: DateTime.t(),
          resume_at: DateTime.t(),
          resume_source: :reset_time | :default
        }
  @type lift :: %{lifted_at: DateTime.t(), reason: String.t()}
  @type loaded :: %{pause: persisted_pause() | nil, strikes: %{String.t() => pos_integer()}, last_lift: map() | nil}

  @doc """
  Resolves the store from orchestrator options (`codex_quota_store: %{dir:, instance:}`) or from
  `AXIOM_CODEX_QUOTA_STATE_DIR` + `AXIOM_SERVICE`. Returns `{:ok, nil}` when persistence is not
  configured (in-memory pause only, as before), `{:ok, store}`, or `{:error, reason}` for an
  invalid configuration.
  """
  @spec resolve(keyword()) :: {:ok, t() | nil} | {:error, String.t()}
  def resolve(opts) do
    case Keyword.get(opts, :codex_quota_store) do
      %{dir: dir, instance: instance} -> build(dir, instance)
      nil -> from_env(System.get_env("AXIOM_CODEX_QUOTA_STATE_DIR"), System.get_env("AXIOM_SERVICE"))
      other -> {:error, "invalid codex_quota_store option: #{inspect(other)}"}
    end
  end

  defp from_env(dir, _instance) when dir in [nil, ""], do: {:ok, nil}
  defp from_env(dir, instance), do: build(dir, instance)

  defp build(dir, instance) when is_binary(dir) and is_binary(instance) do
    cond do
      Path.type(dir) != :absolute -> {:error, "AXIOM_CODEX_QUOTA_STATE_DIR must be an absolute path"}
      not Regex.match?(@instance_pattern, instance) -> {:error, "invalid instance name for the Codex quota state file"}
      true -> {:ok, %{dir: Path.expand(dir), instance: instance}}
    end
  end

  defp build(_dir, _instance), do: {:error, "AXIOM_CODEX_QUOTA_STATE_DIR is set but AXIOM_SERVICE (instance name) is missing"}

  @spec state_path(t()) :: String.t()
  def state_path(%{dir: dir, instance: instance}), do: Path.join(dir, "#{instance}.json")

  @spec lift_path(t()) :: String.t()
  def lift_path(%{dir: dir, instance: instance}), do: Path.join(dir, "#{instance}.lift.json")

  @doc "Reads the state file. A missing file is an empty state."
  @spec load(t()) :: {:ok, loaded()} | {:error, String.t()}
  def load(store) do
    path = state_path(store)

    with {:ok, binary} <- read_regular(path, @max_state_bytes),
         {:ok, decoded} <- decode(binary),
         {:ok, loaded} <- validate_state(decoded) do
      {:ok, loaded}
    else
      :missing -> {:ok, %{pause: nil, strikes: %{}, last_lift: nil}}
      {:error, reason} -> {:error, "#{path}: #{reason}"}
    end
  rescue
    error -> {:error, "#{state_path(store)}: #{Exception.message(error)}"}
  end

  @doc "Atomically replaces the state file (temporary file + rename, mode 0600)."
  @spec save(t(), persisted_pause() | nil, map(), map() | nil, DateTime.t()) :: :ok | {:error, String.t()}
  def save(store, pause, strikes, last_lift, %DateTime{} = now) do
    body =
      Jason.encode!(%{
        "version" => @version,
        "instance" => store.instance,
        "updated_at" => iso(now),
        "pause" => encode_pause(pause),
        "strikes" => strikes,
        "last_lift" => last_lift
      })

    with :ok <- ensure_dir(store.dir) do
      atomic_write(state_path(store), body)
    end
  rescue
    # Called from the orchestrator: never crash it over persistence.
    error -> {:error, "cannot encode or write the state (#{Exception.message(error)})"}
  end

  @doc """
  Reads and removes the lift file. Returns `:none`, `{:ok, lift}`, or `{:error, reason}` for a
  file that is not a valid lift request (also removed, so it is reported once).
  """
  @spec take_lift(t()) :: :none | {:ok, lift()} | {:error, String.t()}
  def take_lift(store) do
    path = lift_path(store)

    case read_lift(path) do
      :missing ->
        :none

      other ->
        case File.rm(path) do
          :ok -> :ok
          {:error, :enoent} -> :ok
          {:error, reason} -> Logger.warning("Codex quota lift file #{path} could not be removed: #{inspect(reason)}")
        end

        case other do
          {:ok, lift} -> {:ok, lift}
          {:error, reason} -> {:error, "#{path}: #{reason}"}
        end
    end
  end

  # -- reading ----------------------------------------------------------------------------------

  defp read_lift(path) do
    with {:ok, binary} <- read_regular(path, @max_lift_bytes),
         {:ok, decoded} <- decode(binary) do
      validate_lift(decoded)
    end
  rescue
    error -> {:error, Exception.message(error)}
  end

  defp read_regular(path, max_bytes) do
    case File.lstat(path) do
      {:error, :enoent} ->
        :missing

      {:error, reason} ->
        {:error, "cannot stat (#{inspect(reason)})"}

      {:ok, %File.Stat{type: :regular, size: size}} when size > max_bytes ->
        {:error, "larger than #{max_bytes} bytes"}

      {:ok, %File.Stat{type: :regular}} ->
        case File.read(path) do
          {:ok, binary} when byte_size(binary) <= max_bytes -> {:ok, binary}
          {:ok, _binary} -> {:error, "larger than #{max_bytes} bytes"}
          {:error, reason} -> {:error, "cannot read (#{inspect(reason)})"}
        end

      {:ok, %File.Stat{type: type}} ->
        {:error, "not a regular file (#{type})"}
    end
  end

  defp decode(binary) do
    case Jason.decode(binary) do
      {:ok, %{} = map} -> {:ok, map}
      {:ok, _other} -> {:error, "not a JSON object"}
      {:error, _reason} -> {:error, "invalid JSON"}
    end
  end

  defp validate_state(%{"version" => @version} = map) do
    with {:ok, pause} <- decode_pause(Map.get(map, "pause")),
         {:ok, strikes} <- decode_strikes(Map.get(map, "strikes", %{})) do
      {:ok, %{pause: pause, strikes: strikes, last_lift: decode_last_lift(Map.get(map, "last_lift"))}}
    end
  end

  defp validate_state(_map), do: {:error, "unsupported version"}

  defp decode_pause(nil), do: {:ok, nil}

  defp decode_pause(%{} = pause) do
    with {:ok, code} <- bounded_string(pause, "code", 64),
         {:ok, message} <- string_field(pause, "message"),
         {:ok, issue_id} <- bounded_string(pause, "issue_id", 256),
         {:ok, identifier} <- bounded_string(pause, "identifier", 64),
         {:ok, paused_at} <- datetime_field(pause, "paused_at"),
         {:ok, resume_at} <- datetime_field(pause, "resume_at"),
         {:ok, source} <- resume_source(Map.get(pause, "resume_source")) do
      {:ok,
       %{
         code: code,
         message: truncate(message, @max_message_bytes),
         issue_id: issue_id,
         identifier: identifier,
         paused_at: paused_at,
         resume_at: resume_at,
         resume_source: source
       }}
    end
  end

  defp decode_pause(_pause), do: {:error, "pause is not an object"}

  defp decode_strikes(%{} = strikes) when map_size(strikes) <= @max_strike_entries do
    if Enum.all?(strikes, fn {issue_id, count} -> is_binary(issue_id) and byte_size(issue_id) <= 256 and is_integer(count) and count > 0 and count <= 1_000 end) do
      {:ok, strikes}
    else
      {:error, "invalid strikes"}
    end
  end

  defp decode_strikes(_strikes), do: {:error, "invalid strikes"}

  # Informational only (state API / status): never a reason to reject the file.
  defp decode_last_lift(%{"lifted_at" => lifted_at, "outcome" => outcome} = lift) when is_binary(lifted_at) and is_binary(outcome) do
    %{
      "lifted_at" => truncate(lifted_at, 40),
      "outcome" => truncate(outcome, 40),
      "reason" => if(is_binary(lift["reason"]), do: truncate(lift["reason"], @max_reason_bytes), else: ""),
      "applied_at" => if(is_binary(lift["applied_at"]), do: truncate(lift["applied_at"], 40), else: nil)
    }
  end

  defp decode_last_lift(_lift), do: nil

  defp validate_lift(%{} = lift) do
    with {:ok, lifted_at} <- datetime_field(lift, "lifted_at") do
      reason = if is_binary(lift["reason"]), do: truncate(lift["reason"], @max_reason_bytes), else: ""
      {:ok, %{lifted_at: lifted_at, reason: reason}}
    end
  end

  defp bounded_string(map, key, max) do
    case Map.get(map, key) do
      value when is_binary(value) and value != "" and byte_size(value) <= max -> {:ok, value}
      _ -> {:error, "invalid #{key}"}
    end
  end

  defp string_field(map, key) do
    case Map.get(map, key) do
      value when is_binary(value) -> {:ok, value}
      _ -> {:error, "invalid #{key}"}
    end
  end

  defp datetime_field(map, key) do
    with value when is_binary(value) and byte_size(value) <= 40 <- Map.get(map, key),
         {:ok, %DateTime{} = dt, _offset} <- DateTime.from_iso8601(value) do
      {:ok, DateTime.truncate(dt, :second)}
    else
      _ -> {:error, "invalid #{key}"}
    end
  end

  defp resume_source("reset_time"), do: {:ok, :reset_time}
  defp resume_source("default"), do: {:ok, :default}
  defp resume_source(_source), do: {:error, "invalid resume_source"}

  defp truncate(value, max) when byte_size(value) > max, do: value |> binary_part(0, max) |> String.replace_invalid()
  defp truncate(value, _max), do: value

  # -- writing ----------------------------------------------------------------------------------

  defp encode_pause(nil), do: nil

  defp encode_pause(pause) do
    %{
      "code" => pause.code,
      "message" => pause.message,
      "issue_id" => pause.issue_id,
      "identifier" => pause.identifier,
      "paused_at" => iso(pause.paused_at),
      "resume_at" => iso(pause.resume_at),
      "resume_source" => Atom.to_string(pause.resume_source)
    }
  end

  defp ensure_dir(dir) do
    case File.lstat(dir) do
      {:ok, %File.Stat{type: :directory}} ->
        :ok

      {:ok, %File.Stat{type: type}} ->
        {:error, "#{dir} is not a directory (#{type})"}

      {:error, :enoent} ->
        with :ok <- File.mkdir_p(dir),
             :ok <- File.chmod(dir, 0o700) do
          :ok
        else
          {:error, reason} -> {:error, "cannot create #{dir} (#{inspect(reason)})"}
        end

      {:error, reason} ->
        {:error, "cannot stat #{dir} (#{inspect(reason)})"}
    end
  end

  defp atomic_write(path, body) do
    tmp = Path.join(Path.dirname(path), ".#{Path.basename(path)}.tmp-#{System.unique_integer([:positive])}")

    result =
      with {:ok, io} <- :file.open(String.to_charlist(tmp), [:write, :exclusive, :binary, :raw]),
           :ok <- write_synced(io, tmp, body) do
        :file.rename(String.to_charlist(tmp), String.to_charlist(path))
      end

    case result do
      :ok ->
        :ok

      {:error, reason} ->
        _ = File.rm(tmp)
        {:error, "cannot write #{path} (#{inspect(reason)})"}
    end
  end

  defp write_synced(io, tmp, body) do
    with :ok <- :file.change_mode(String.to_charlist(tmp), 0o600),
         :ok <- :file.write(io, body),
         :ok <- :file.sync(io) do
      :file.close(io)
    else
      error ->
        _ = :file.close(io)
        error
    end
  end

  defp iso(%DateTime{} = dt), do: dt |> DateTime.truncate(:second) |> DateTime.to_iso8601()
end

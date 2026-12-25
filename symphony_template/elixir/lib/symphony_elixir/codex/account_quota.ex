defmodule SymphonyElixir.Codex.AccountQuota do
  @moduledoc """
  Classifies Codex turn errors caused by an exhausted account-level quota and computes when to
  try again.

  When the Codex account hits its usage limit every turn fails within a second with
  `codexErrorInfo: "usageLimitExceeded"` and a message such as "... or try again at 12:26 PM."
  Retrying before the reset only burns launches, so the orchestrator pauses dispatching until the
  reset time read from that message, or for a fixed default when the message carries no time.

  The error comes from the Codex App Server's own protocol messages (`turn/completed` and the
  `error` notification), never from the agent's output, so the agent cannot trigger a pause.
  """

  # Account- or billing-level limits that no retry fixes before an external reset or top-up.
  # rateLimitExceeded and serverOverloaded are transient and handled by Codex itself; they are not
  # listed. Codex sends camelCase on the v2 protocol and snake_case in rollout files.
  @quota_codes %{
    "usagelimitexceeded" => "usageLimitExceeded",
    "apikeyspendlimitexceeded" => "apiKeySpendLimitExceeded",
    "projectspendlimitexceeded" => "projectSpendLimitExceeded",
    "organizationspendlimitexceeded" => "organizationSpendLimitExceeded",
    "gatewayspendlimitexceeded" => "gatewaySpendLimitExceeded"
  }

  @max_message_bytes 500
  # Wait this long after the announced reset before launching again (clock skew, rounding of the
  # announced minute).
  @reset_margin_ms 60_000
  # Used when no reset time can be read from the message.
  @default_pause_ms 60 * 60_000
  @min_pause_ms 60_000
  # Weekly limits reset at most 7 days ahead; anything further is treated as a misread.
  @max_pause_ms 8 * 24 * 60 * 60_000

  @months ~w(jan feb mar apr may jun jul aug sep oct nov dec)

  @type quota :: %{code: String.t(), message: String.t()}

  @spec default_pause_ms() :: pos_integer()
  def default_pause_ms, do: @default_pause_ms

  @doc "Longest pause ever taken (also the clamp for a pause restored from disk)."
  @spec max_pause_ms() :: pos_integer()
  def max_pause_ms, do: @max_pause_ms

  @doc """
  Returns `{:ok, quota}` when a Codex `TurnError` map (`turn.error` of `turn/completed`, or
  `params.error` of the `error` notification) is an account-level quota error, else `:error`.
  """
  @spec classify(term()) :: {:ok, quota()} | :error
  def classify(%{} = error) do
    info = Map.get(error, "codexErrorInfo", Map.get(error, "codex_error_info"))

    with code when is_binary(code) <- info,
         {:ok, canonical} <- Map.fetch(@quota_codes, normalize_code(code)) do
      {:ok, %{code: canonical, message: bounded_message(Map.get(error, "message"))}}
    else
      _ -> :error
    end
  end

  def classify(_error), do: :error

  @doc """
  When to dispatch again after `quota` was observed at `now` (UTC).

  Returns `{resume_at, :reset_time}` when the message names a reset time, or
  `{resume_at, :default}` otherwise. Never raises: a reset outside the current local year ±1, or
  one the local-time conversion rejects, is a default pause. The result is always between one
  minute and eight days after `now`.

  Codex formats the reset in the host's local time zone as `%-I:%M %p` for a reset later the same
  day, or `%b %-d<suffix>, %Y %-I:%M %p` otherwise. Options (for tests): `:local_to_utc`
  (`NaiveDateTime -> {:ok, DateTime} | :error`) and `:utc_to_local` (`DateTime -> NaiveDateTime`).
  """
  @spec resume_at(quota(), DateTime.t(), keyword()) :: {DateTime.t(), :reset_time | :default}
  def resume_at(quota, now, opts \\ [])

  def resume_at(%{message: message}, %DateTime{} = now, opts) do
    local_to_utc = Keyword.get(opts, :local_to_utc, &erlang_local_to_utc/1)
    utc_to_local = Keyword.get(opts, :utc_to_local, &erlang_utc_to_local/1)

    # Total: this runs in the orchestrator's :DOWN handler, so nothing read from the message may
    # raise there. Any failure is a default pause.
    case reset_utc(message, now, local_to_utc, utc_to_local) do
      {:ok, %DateTime{} = reset} ->
        delay = DateTime.diff(reset, now, :millisecond) + @reset_margin_ms
        {now |> DateTime.add(clamp(delay), :millisecond) |> DateTime.truncate(:second), :reset_time}

      _ ->
        default_resume(now)
    end
  end

  def resume_at(_quota, %DateTime{} = now, _opts), do: default_resume(now)

  defp reset_utc(message, now, local_to_utc, utc_to_local) do
    local_now = utc_to_local.(now)

    with {:ok, %NaiveDateTime{year: year} = local_reset} <- parse_reset(message, local_now),
         # Codex announces a reset at most days ahead: any other year is a misread.
         true <- abs(year - local_now.year) <= 1 do
      local_to_utc.(local_reset)
    else
      _ -> :error
    end
  rescue
    _error -> :error
  end

  defp default_resume(now), do: {now |> DateTime.add(@default_pause_ms, :millisecond) |> DateTime.truncate(:second), :default}

  defp clamp(delay_ms), do: delay_ms |> max(@min_pause_ms) |> min(@max_pause_ms)

  defp parse_reset(message, %NaiveDateTime{} = local_now) when is_binary(message) do
    regex = ~r/try again at (?:([a-z]{3}) (\d{1,2})(?:st|nd|rd|th)?, (\d{4}) )?(\d{1,2}):(\d{2}) ?([ap]m)/iu

    case Regex.run(regex, message) do
      [_all, "", "", "", hour, minute, meridiem] ->
        build(local_now.year, local_now.month, local_now.day, hour, minute, meridiem)

      [_all, month, day, year, hour, minute, meridiem] ->
        case Enum.find_index(@months, &(&1 == String.downcase(month))) do
          nil -> :error
          index -> build(String.to_integer(year), index + 1, String.to_integer(day), hour, minute, meridiem)
        end

      _ ->
        :error
    end
  end

  defp parse_reset(_message, _local_now), do: :error

  defp build(year, month, day, hour, minute, meridiem) do
    hour = String.to_integer(hour)
    minute = String.to_integer(minute)

    with true <- hour in 1..12 and minute in 0..59,
         hour24 = rem(hour, 12) + if(String.downcase(meridiem) == "pm", do: 12, else: 0),
         {:ok, naive} <- NaiveDateTime.new(year, month, day, hour24, minute, 0) do
      {:ok, naive}
    else
      _ -> :error
    end
  end

  defp erlang_utc_to_local(%DateTime{} = utc) do
    utc
    |> DateTime.to_naive()
    |> NaiveDateTime.truncate(:second)
    |> NaiveDateTime.to_erl()
    |> :calendar.universal_time_to_local_time()
    |> NaiveDateTime.from_erl!()
  end

  defp erlang_local_to_utc(%NaiveDateTime{} = local) do
    # [] for a local time skipped by a DST change; two entries for an ambiguous one (take the
    # later, so the pause never ends early).
    case :calendar.local_time_to_universal_time_dst(NaiveDateTime.to_erl(local)) do
      [] -> :error
      utcs -> {:ok, utcs |> List.last() |> NaiveDateTime.from_erl!() |> DateTime.from_naive!("Etc/UTC")}
    end
  end

  defp normalize_code(code), do: code |> String.replace("_", "") |> String.downcase()

  defp bounded_message(message) when is_binary(message) do
    if byte_size(message) > @max_message_bytes do
      message |> binary_part(0, @max_message_bytes) |> String.replace_invalid()
    else
      message
    end
  end

  defp bounded_message(_message), do: ""
end

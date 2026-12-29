import { execFileSync } from "node:child_process";
import {
  constants,
  openSync,
  closeSync,
  readFileSync,
  fstatSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, isAbsolute } from "node:path";
import { setTimeout } from "node:timers/promises";
import { fileURLToPath } from "node:url";

export function publishBase(repository, base, workspace) {
  if (!isAbsolute(workspace) || !/^[a-f0-9]{40}$/.test(base))
    throw Error("公開先または SHA が不正です");
  execFileSync(
    "python3",
    [
      "-I",
      fileURLToPath(new URL("./publish-base.py", import.meta.url)),
      repository,
      base,
      workspace,
    ],
    { timeout: 60000, killSignal: "SIGKILL", stdio: ["ignore", "pipe", "pipe"] },
  );
}

export async function retryBusy(read) {
  for (let attempt = 1; ; attempt++) {
    try {
      return await read();
    } catch (error) {
      if (attempt >= 3 || (error.code !== "SQLITE_BUSY" && error.cause?.code !== "SQLITE_BUSY"))
        throw error;
      await setTimeout(200);
    }
  }
}

export async function submitPatch({
  remote,
  header,
  branch,
  target,
  paths,
  base,
  head,
  patch,
  current,
}) {
  const scratch = mkdtempSync(join(tmpdir(), "axiom-patch-"));
  const repo = join(scratch, "repo");
  let reason = "競合後は作業領域直下から提出できません。今回のパッチを読み取れません";
  try {
    const fd = openSync(patch, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      if (!fstatSync(fd).isFile()) throw Error();
      const data = readFileSync(fd);
      if (!data.length) {
        reason = "パッチが空です";
        throw Error();
      }
      writeFileSync(join(scratch, "input"), data);
    } finally {
      closeSync(fd);
    }
    const git = (args, cwd = repo) =>
      execFileSync("git", args, {
        cwd,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
        timeout: 60000,
      });
    const auth = header ? ["-c", header] : [];
    reason = "リポジトリを取得できません";
    git([...auth, "clone", "--quiet", "--no-checkout", "--", remote, repo], scratch);
    const refs = [target, branch].map((name) => "refs/heads/" + name);
    reason = "main または候補ブランチが移動しました";
    if (
      git(["rev-parse", "refs/remotes/origin/" + target]).trim() !== base ||
      git(["rev-parse", "refs/remotes/origin/" + branch]).trim() !== head
    )
      throw Error();
    git(["checkout", "--detach", base]);
    reason = "パッチを適用できません";
    for (const flags of [["--check"], []])
      git(["apply", ...flags, "--index", join(scratch, "input")]);
    const files = git(["diff", "--cached", "--no-renames", "--name-only", "-z"])
      .split("\0")
      .filter(Boolean);
    reason = "変更が空、または許可範囲外です";
    if (!files.length || files.some((path) => !paths.includes(path))) throw Error();
    reason = "新しいコミットまたは親が不正です";
    git([
      "-c",
      "user.name=AXIOM Symphony",
      "-c",
      "user.email=symphony@axiom.invalid",
      "-c",
      "core.hooksPath=/dev/null",
      "commit",
      "--no-verify",
      "--quiet",
      "-m",
      branch + ": conflict rework",
    ]);
    const sha = git(["rev-parse", "HEAD"]).trim();
    if (
      !/^[a-f0-9]{40}$/.test(sha) ||
      sha === head ||
      sha === base ||
      git(["rev-list", "--parents", "-1", sha]).trim() !== sha + " " + base
    )
      throw Error();
    reason = "main または候補ブランチが移動しました";
    const latest = git([...auth, "ls-remote", "--heads", "origin", ...refs]).split("\n");
    if (!latest.includes(base + "\t" + refs[0]) || !latest.includes(head + "\t" + refs[1]))
      throw Error();
    reason = "現在の起動枠と実行 ID が一致しません";
    if (!(await current())) throw Error();
    reason = "候補ブランチの更新に失敗しました";
    git([
      ...auth,
      "push",
      "--force-with-lease=" + refs[1] + ":" + head,
      "origin",
      sha + ":" + refs[1],
    ]);
    return { base, head: sha, files };
  } catch {
    throw Error("提出を拒否しました。" + reason);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

export function patchPath(run, target) {
  const [generation, attempt] = JSON.parse(run.slot);
  if (run.target !== target) throw Error("対象ブランチが一致しません");
  return join(process.cwd(), `.axiom-patch-g${generation}-a${attempt}.diff`);
}

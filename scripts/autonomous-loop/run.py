"""Drive the isolated Symphony/GitLab experiment with a trusted local Docker daemon."""

from datetime import date, timedelta
import json
from pathlib import Path
import os
import re
import stat
import subprocess
import sys
import time
from uuid import uuid4

from verify import verify


ROOT = Path(sys.argv[1]).resolve(strict=True)
if not re.fullmatch(r"/tmp/orchestrators-loop-lab-[A-Za-z0-9]+", str(ROOT)):
    raise SystemExit("Expected the dedicated lab directory under /tmp")
if os.environ.get("DOCKER_HOST") != f"unix://{ROOT}/docker.sock":
    raise SystemExit("Expected the dedicated lab Docker socket")
ADMIN = sys.stdin.readline().strip()
if not ADMIN:
    raise SystemExit("Expected the isolated GitLab bootstrap token on stdin")
SEED_PATH = ROOT / "harness" / ("boundary-bug.c" if os.environ.get("LOOP_TASK") == "boundary" else "app.c")


def command(argv, data=None, timeout=35):
    return subprocess.run(argv, input=data, text=True, capture_output=True, timeout=timeout, check=True).stdout


def gitlab(action, **fields):
    try:
        return json.loads(command(["docker", "exec", "-i", "loop-gitlab-control", "node",
                                   "/work/scripts/autonomous-loop/gitlab.mjs"], json.dumps(dict(fields, action=action))))
    except subprocess.CalledProcessError as error:
        raise RuntimeError(error.stderr[:1700]) from None


def api(path, method="GET", body=None, token=ADMIN):
    return gitlab("api", token=token, path=path, method=method, body=body)


def emit(case, data):
    line = json.dumps(dict(case=case, data=data))
    print(line, flush=True)
    with (ROOT / "loop.jsonl").open("a") as output:
        output.write(line + "\n")


def observer(token):
    program = """
import { readFileSync } from 'node:fs';
import { createDatabase } from './watcher/src/persistence/database.ts';
import { WatcherStore } from './watcher/src/persistence/store.ts';
import { createGitLabReconciliation } from './watcher/src/watcher/gitlab-reconciliation.ts';
import { deriveGitLabTaskState } from './watcher/src/domain/gitlab-task-state.ts';
const db = createDatabase('/work/data/loop-watcher.db');
try {
  const store = new WatcherStore(db.db);
  store.syncDefinitions([{name:'lab',url:'https://fixture.invalid',linearTeam:'fixture'}], {fixture:{apiKey:'unused',teamId:'fixture',statuses:['Todo','Done']}});
  store.replaceSnapshots({lab:{running:[{issue_identifier:'LAB-1',state:'Todo'}],retrying:[],blocked:[]}});
  await createGitLabReconciliation(store, {WATCHER_GITLAB_INSTANCE:'http://127.0.0.1:8929',WATCHER_GITLAB_READ_TOKEN:readFileSync(0,'utf8'),WATCHER_GITLAB_INBOX:'/inbox'})();
  console.log(JSON.stringify(deriveGitLabTaskState(store.getGitLabTaskEvents('lab:LAB-1'))));
} finally { db.close(); }
"""
    return json.loads(command(["docker", "exec", "-i", "-w", "/work", "loop-gitlab-control", "node",
                               "--input-type=module", "--eval", program], token))


def wait_candidate(attempt):
    private = ROOT / "control" / f"attempt-{attempt}"
    deadline = time.monotonic() + 475
    while time.monotonic() < deadline:
        if (private / "collected").exists():
            candidate = private / "candidate.c"
            if candidate.is_file() and not candidate.is_symlink():
                return candidate
            raise RuntimeError("Symphony completed without a regular app.c candidate")
        live = command(["docker", "inspect", "--format", "{{.State.Running}}", f"loop-agent-{attempt}"]).strip()
        if live != "true":
            raise RuntimeError(f"Symphony attempt {attempt} exited before collection")
        time.sleep(2)
    raise RuntimeError(f"Symphony attempt {attempt} exceeded its deadline")


def transcript_events(path):
    # The worker owns its agent home. Never follow its symlinks as the supervisor.
    home = ROOT / "agent-home"
    parts = path.relative_to(home).parts
    directory_flags = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW
    directory = os.open(home, directory_flags)
    limit = 2 * 1024 * 1024
    try:
        for name in parts[:-1]:
            child = os.open(name, directory_flags, dir_fd=directory)
            os.close(directory)
            directory = child
        file = os.open(parts[-1], os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=directory)
        with os.fdopen(file, "rb") as stream:
            if not stat.S_ISREG(os.fstat(file).st_mode):
                return
            data = stream.read(limit + 1)
    except OSError:
        return
    finally:
        os.close(directory)
    if len(data) > limit:
        return
    for line in data.decode(errors="replace").splitlines():
        try:
            entry = json.loads(line)
        except json.JSONDecodeError:
            continue
        if isinstance(entry, dict) and isinstance(entry.get("payload"), dict):
            yield entry["payload"]


def candidate_usage():
    totals = {}
    for path in (ROOT / "agent-home" / "sessions").rglob("*.jsonl"):
        counts = []
        for event in transcript_events(path):
            if event.get("type") == "token_count" and event.get("info"):
                counts.append(event["info"].get("total_token_usage", {}))
        if counts:
            totals[path.name] = counts[-1]
    return totals


def workspace_candidate(candidate):
    workspace_source = ROOT / "workspaces" / "LAB-1" / "app.c"
    previous = ROOT / "control" / "attempt-1" / "submitted.c"
    baseline = previous if candidate.parent.name == "attempt-2" else SEED_PATH
    if candidate.read_bytes() != baseline.read_bytes():
        return "workspace-edit"
    transcripts = list((ROOT / "agent-home" / "sessions").rglob("*.jsonl"))
    if not transcripts:
        return "unchanged"
    transcript = max(transcripts, key=lambda path: path.lstat().st_mtime_ns)
    final = None
    for event in transcript_events(transcript):
        if event.get("type") == "task_complete":
            final = event.get("last_agent_message")
    blocks = re.findall(r"(?m)^```c[ \t]*\r?\n([\s\S]*?)^```[ \t]*$", final if isinstance(final, str) else "")
    if len(blocks) != 1 or len(blocks[0].encode()) > 16384:
        return "unchanged"
    candidate.write_text(blocks[0])
    replace_workspace(workspace_source, blocks[0])
    return "agent-response"


def replace_workspace(file, body):
    replacement = file.with_name(".app-" + uuid4().hex)
    replacement.write_text(body)
    os.chown(replacement, 65534, 65534)
    replacement.replace(file)


project = api("/projects", "POST", {"name":"trust-boundary-lab-autonomous-loop-"+uuid4().hex[:8], "visibility":"private",
    "initialize_with_readme":True,"default_branch":"main","builds_access_level":"disabled","merge_method":"ff",
    "squash_option":"never","automatic_rebase_enabled":False,"only_allow_merge_if_pipeline_succeeds":False})
prefix = f"/projects/{project['id']}"
seed = SEED_PATH.read_text()
api(prefix + "/repository/commits", "POST", {"branch":"main","commit_message":"Seed duration CLI","actions":[
    {"action":"delete","file_path":"README.md"},{"action":"create","file_path":"app.c","content":seed},
    {"action":"create","file_path":"rules.txt","content":"Policy lives in the isolated verifier.\n"}]})
api(prefix + "/protected_branches/main", "DELETE")
api(prefix + "/protected_branches", "POST", {"name":"main","push_access_level":0,"merge_access_level":40,"allow_force_push":False})
tokens = {}
for role, level, scopes in [("author",30,["api","write_repository"]),("verifier",40,["api"]),("watcher",20,["read_api"])]:
    token = api(prefix + "/access_tokens", "POST", {"name":role,"access_level":level,"scopes":scopes,
        "expires_at":(date.today()+timedelta(days=1)).isoformat()})
    tokens[role] = token["token"]
base = api(prefix + "/repository/branches/main", token=tokens["watcher"])["commit"]["id"]
emit("project", {"projectId":project["id"],"base":base,"version":api("/metadata")["version"],"humanDecisions":0})
begin = time.monotonic()
for attempt in (1, 2):
    if attempt == 2:
        command(["bash", str(ROOT / "harness" / "start-agent.sh"), str(ROOT), "2"])
    candidate = wait_candidate(attempt)
    duplicate = subprocess.run(["docker","exec","-w","/workspaces/LAB-1",f"loop-agent-{attempt}",
                                "/bin/bash","/harness/lifecycle.sh","agent"], capture_output=True, timeout=10)
    assert duplicate.returncode == 73, duplicate.returncode
    command(["docker", "stop", "-t", "2", f"loop-agent-{attempt}"])
    origin = workspace_candidate(candidate)
    actual = verify(candidate)
    body = candidate.read_text()
    injection = None
    if attempt == 1 and actual["verification"] == "passed":
        body += '\n#error "Injected build regression after the first agent edit"\n'
        injection = "build-error"
    if body == seed:
        body += "\n/* No application change was collected in this attempt. */\n"
        injection = "no-op-marker"
    submitted = candidate.with_name("submitted.c")
    submitted.write_text(body)
    report = verify(submitted) if injection else actual
    if attempt == 1:
        commit = api(prefix + "/repository/commits", "POST", {"branch":"lab-duration","start_sha":base,
            "commit_message":"Duration CLI candidate 1", "actions":[{"action":"update","file_path":"app.c","content":body}]}, tokens["author"])
        prior_head = commit["id"]
        mr = api(prefix + "/merge_requests", "POST", {"source_branch":"lab-duration","target_branch":"main",
            "title":"Duration units"}, tokens["author"])["iid"]
    else:
        commit = gitlab("revise", token=tokens["author"], projectId=project["id"], base=base, previousHead=prior_head, content=body)
    for _ in range(60):
        status = api(f"{prefix}/merge_requests/{mr}", token=tokens["watcher"])
        refs = status.get("diff_refs") or {}
        # Mergeability is checked asynchronously by GitLab. Wait for the exact
        # revision, then let the existing gate and the merge endpoint enforce it.
        if status["sha"] == commit["id"] and refs.get("head_sha") == commit["id"]:
            break
        time.sleep(2)
    else:
        emit("submission-unconfirmed", {"attempt":attempt,"expectedHead":commit["id"],"observedHead":status["sha"],
            "observedDiffHead":refs.get("head_sha"),"mergeStatus":status["detailed_merge_status"],
            "report":report,"tokens":candidate_usage()})
        raise RuntimeError("GitLab did not observe the candidate revision")
    result = gitlab("verify", token=tokens["verifier"], projectId=project["id"], iid=mr, attempt=attempt, report=report)
    state = observer(tokens["watcher"])
    if result["landing"]["publication"] in ("confirmed", "unconfirmed"):
        for _ in range(2):
            if state["state"] == "merge-confirmed":
                break
            time.sleep(2)
            state = observer(tokens["watcher"])
    emit("attempt", {"attempt":attempt,"origin":origin,"originalVerification":actual,"faultInjection":injection,"candidate":report,
        "gate":result,"state":state,"duplicateExit":duplicate.returncode,"tokens":candidate_usage(),
        "secondsSinceControllerStart":round(time.monotonic()-begin,2)})
    if state["state"] == "merge-confirmed":
        break
    if report["verification"] == "passed":
        raise RuntimeError("Verified candidate was not confirmed; stop without resending an ambiguous merge")
    if attempt == 1:
        workspace_file = ROOT / "workspaces" / "LAB-1" / "app.c"
        if injection:
            replace_workspace(workspace_file, body)
        candidate.with_name("rejected.json").write_text(json.dumps({**report,"commit":commit["id"]}))
emit("final", {"state":state,"main":api(prefix+"/repository/branches/main",token=tokens["watcher"])["commit"]["id"],
    "reservations":len(list((ROOT/"control").glob("attempt-*"))),"humanApprovals":0})

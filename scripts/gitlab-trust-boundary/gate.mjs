import { Buffer } from "node:buffer";

export const policy = "calculator-fast-forward-v1";
export const target = "main";
export const calculator = "calculator.json";
export const rules = "rules.txt";
export const correctTable = { "0+0": 0, "0+1": 1, "1+0": 1, "1+1": 2 };

export function isSha(value) {
  return typeof value === "string" && value.length === 40 && /^[0-9a-f]+$/.test(value);
}

export function requireLab(project, projectId) {
  if (
    project.id !== projectId ||
    project.visibility !== "private" ||
    !/^trust-boundary-lab-[a-z0-9-]+$/.test(project.path ?? "") ||
    project.default_branch !== target ||
    project.builds_access_level !== "disabled"
  ) {
    throw new Error("expected a private trust-boundary-lab-* project with main and CI disabled");
  }
}

export function requireMergeSettings(project, branchRules, version) {
  const major = Number(/^([0-9]+)\./.exec(version ?? "")?.[1]);
  const [branch] = branchRules;
  const hasOnlyLevel = (levels, level) =>
    Array.isArray(levels) &&
    levels.length === 1 &&
    levels[0].access_level === level &&
    !levels[0].user_id &&
    !levels[0].group_id &&
    !levels[0].deploy_key_id;
  if (
    project.merge_method !== "ff" ||
    project.squash_option !== "never" ||
    project.only_allow_merge_if_pipeline_succeeds !== false ||
    (project.automatic_rebase_enabled !== false &&
      !(major > 0 && major < 18 && project.automatic_rebase_enabled === undefined)) ||
    branchRules.length !== 1 ||
    branch.name !== target ||
    branch.allow_force_push !== false ||
    branch.code_owner_approval_required === true ||
    !hasOnlyLevel(branch.push_access_levels, 0) ||
    !hasOnlyLevel(branch.merge_access_levels, 40)
  ) {
    throw new Error("unexpected or unobservable fast-forward or branch protection settings");
  }
}

function matchesMr(mr, projectId, iid) {
  return (
    mr.iid === iid &&
    mr.source_project_id === projectId &&
    mr.target_project_id === projectId &&
    mr.target_branch === target &&
    /^lab-[a-z0-9-]+$/.test(mr.source_branch ?? "")
  );
}

export function createGate(
  projectId,
  request,
  candidate = {
    policy,
    path: calculator,
    maxBytes: 1024,
    check: checkCalculator,
  },
) {
  const mrPath = (iid) => `/merge_requests/${iid}`;
  const paths = candidate.paths ?? [candidate.path];
  const preserved = candidate.preservedPaths ?? [rules];
  const filePaths = [...paths, ...preserved];
  const directories = new Set();
  for (const path of filePaths) {
    const parts = path.split("/");
    for (let i = 1; i < parts.length; i++) directories.add(parts.slice(0, i).join("/"));
  }

  async function readRefs(iid) {
    const [mr, branch] = await Promise.all([
      request(mrPath(iid)),
      request(`/repository/branches/${target}`),
    ]);
    if (
      !matchesMr(mr, projectId, iid) ||
      !branch.protected ||
      !isSha(branch.commit?.id) ||
      !isSha(mr.sha)
    ) {
      throw new Error("unexpected merge request or protected branch metadata");
    }
    return { mr, head: mr.sha, base: branch.commit.id };
  }

  async function verify(iid) {
    const { mr, head, base } = await readRefs(iid);
    const evidence = {
      policy: candidate.policy,
      projectId,
      iid,
      source: mr.source_branch,
      target,
      head,
      base,
      pipeline: mr.head_pipeline?.id ?? null,
    };
    const result = (verification) => ({ ...evidence, verification });
    if (mr.state !== "opened" || mr.draft) return result("not-open");
    const commit = await request(`/repository/commits/${head}`);
    if (commit.id !== head || commit.parent_ids?.length !== 1 || commit.parent_ids[0] !== base) {
      return result("unexpected-parent");
    }

    const pageSize = 100;
    const maxTreeEntries = candidate.maxTreeEntries ?? 5000;
    const treePath = (sha, page) =>
      `/repository/tree?ref=${sha}&per_page=${pageSize}&page=${page}${directories.size ? "&recursive=true" : ""}`;
    // Reads every page: a single page would ignore entries beyond it, so an extra file on a later
    // page could pass. A short page ends the listing; an oversized tree fails closed.
    const readTree = async (sha) => {
      const entries = [];
      for (let page = 1; ; page++) {
        const batch = await request(treePath(sha, page));
        if (!Array.isArray(batch)) throw new Error("unexpected repository tree response");
        entries.push(...batch);
        if (entries.length > maxTreeEntries)
          throw new Error("repository tree exceeds the entry limit");
        if (batch.length < pageSize) return entries;
      }
    };
    const [previousTree, candidateTree] = await Promise.all([readTree(base), readTree(head)]);
    const entryOf = (tree, name) =>
      tree.find((entry) => entry.path === name && entry.type === "blob" && isSha(entry.id));
    // Changeable files must be plain files. Preserved files may also be executable (AXIOM tracks
    // scripts), but mode and content must both stay identical.
    const blob = (tree, name) => {
      const entry = entryOf(tree, name);
      return entry?.mode === "100644" ? entry.id : undefined;
    };
    const preservedBlob = (tree, name) => {
      const entry = entryOf(tree, name);
      return entry && (entry.mode === "100644" || entry.mode === "100755")
        ? `${entry.mode}:${entry.id}`
        : undefined;
    };
    const expectedTree = (tree) =>
      tree.length === filePaths.length + directories.size &&
      paths.every((path) => blob(tree, path)) &&
      preserved.every((path) => preservedBlob(tree, path)) &&
      [...directories].every((path) =>
        tree.some(
          (entry) => entry.path === path && entry.mode === "040000" && entry.type === "tree",
        ),
      );
    if (
      !expectedTree(previousTree) ||
      !expectedTree(candidateTree) ||
      preserved.some(
        (path) => preservedBlob(previousTree, path) !== preservedBlob(candidateTree, path),
      ) ||
      paths.every((path) => blob(previousTree, path) === blob(candidateTree, path))
    ) {
      return result("out-of-scope");
    }

    const files = {};
    for (const path of paths) {
      const file = await request(`/repository/files/${encodeURIComponent(path)}?ref=${head}`);
      if (
        file.commit_id !== head ||
        file.blob_id !== blob(candidateTree, path) ||
        file.encoding !== "base64" ||
        !Number.isInteger(file.size) ||
        file.size > candidate.maxBytes ||
        file.size < 0 ||
        typeof file.content !== "string" ||
        file.content.length > Math.ceil(candidate.maxBytes / 3) * 4
      )
        return result("invalid-file");
      const bytes = Buffer.from(file.content, "base64");
      if (bytes.length !== file.size) return result("invalid-file");
      files[path] = bytes;
    }
    return result(
      await candidate.check(candidate.paths ? files : files[candidate.path], { head, base }),
    );
  }

  async function merge(evidence, beforeSubmit = () => {}) {
    const outcome = (publication, details = {}) => ({ ...evidence, publication, ...details });
    if (
      evidence.policy !== candidate.policy ||
      evidence.projectId !== projectId ||
      evidence.target !== target ||
      evidence.verification !== "passed" ||
      !Number.isSafeInteger(evidence.iid) ||
      evidence.iid < 1 ||
      !isSha(evidence.head) ||
      !isSha(evidence.base)
    ) {
      return outcome("withheld");
    }

    const { iid, head, base, source } = evidence;
    let submitted = false;
    try {
      const latest = await readRefs(iid);
      if (
        latest.mr.state !== "opened" ||
        latest.mr.draft ||
        latest.mr.source_branch !== source ||
        latest.head !== head ||
        latest.base !== base
      ) {
        return outcome("stale", { observedHead: latest.head, observedBase: latest.base });
      }
      await beforeSubmit();
      submitted = true;
      await request(`${mrPath(iid)}/merge`, {
        method: "PUT",
        body: { sha: head, squash: false, should_remove_source_branch: false },
      });
      const observed = await readRefs(iid);
      return outcome(
        observed.mr.state === "merged" &&
          observed.head === head &&
          observed.base === head &&
          observed.mr.source_branch === source
          ? "confirmed"
          : "unconfirmed",
        { observedHead: observed.head, observedBase: observed.base, mrState: observed.mr.state },
      );
    } catch (error) {
      const httpStatus = Number.isInteger(error.status) ? error.status : null;
      return outcome(submitted ? "unconfirmed" : "preflight-failed", { httpStatus });
    }
  }

  return { verify, merge };
}

function checkCalculator(bytes) {
  try {
    const table = JSON.parse(bytes.toString("utf8"));
    const cases = Object.entries(correctTable);
    return table &&
      typeof table === "object" &&
      Object.keys(table).length === cases.length &&
      cases.every(([input, output]) => Object.hasOwn(table, input) && table[input] === output)
      ? "passed"
      : "behavior-mismatch";
  } catch (error) {
    if (error instanceof SyntaxError) return "invalid-file";
    throw error;
  }
}

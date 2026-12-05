'use strict';
// One git commit per change set, on a side branch (default `kopa/live`) of the host's repository.
//
// It never touches the working tree, the index or the checked-out branch: the commit is built with git
// plumbing in a temporary index from the hub's own copy of the files, and only the side branch's ref moves.
// So `git status` in the project looks exactly as before, and `git log kopa/live` reads as the story of the
// session: who asked for what, and what it changed.
const { execFile } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

function git(root, args, opts = {}) {
  return new Promise((resolve) => {
    const child = execFile('git', ['-C', root, ...args], { env: { ...process.env, ...(opts.env || {}) }, maxBuffer: 64 * 1024 * 1024, windowsHide: true, timeout: 20000 },
      (err, stdout, stderr) => resolve({ ok: !err, out: String(stdout || '').trim(), err: String(stderr || (err && err.message) || '').trim() }));
    if (opts.input != null) { child.stdin.on('error', () => {}); child.stdin.end(opts.input); }
  });
}

async function detect(root) {
  if (!root) return null;
  const top = await git(root, ['rev-parse', '--show-toplevel']);
  if (!top.ok) return null;
  const prefix = await git(root, ['rev-parse', '--show-prefix']);
  return { root, top: top.out, prefix: prefix.ok ? prefix.out : '' };
}

function createGitLog({ root, branch = 'kopa/live', log = () => {} }) {
  let repo; // undefined = not looked yet, null = not a repository
  let chain = Promise.resolve();

  // files: [{ path, buf|null }]  (null = deleted). Returns { commit } | { skipped: reason } | { error }.
  function commit({ files, author, email, message }) {
    const job = chain.then(() => run({ files, author, email, message }).catch((e) => ({ error: e.message })));
    chain = job.then(() => {});
    return job;
  }

  async function run({ files, author, email, message }) {
    if (repo === undefined) repo = await detect(root);
    if (!repo) return { skipped: 'not-a-repo' };
    const idx = path.join(os.tmpdir(), `kopa-index-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`);
    const env = { GIT_INDEX_FILE: idx };
    try {
      let parent = await git(root, ['rev-parse', '--verify', '--quiet', `refs/heads/${branch}^{commit}`]);
      if (!parent.ok) parent = await git(root, ['rev-parse', '--verify', '--quiet', 'HEAD^{commit}']);
      const parentSha = parent.ok ? parent.out : null;
      if (parentSha) {
        const rt = await git(root, ['read-tree', parentSha], { env });
        if (!rt.ok) return { error: 'read-tree: ' + rt.err };
      }
      let touched = 0;
      for (const f of files) {
        const rel = repo.prefix + f.path;
        const ign = await git(root, ['check-ignore', '-q', '--', f.path]);
        if (ign.ok) continue; // ignored by the project's .gitignore: not ours to commit
        if (f.buf == null) {
          await git(root, ['update-index', '--force-remove', '--', rel], { env });
          touched++;
          continue;
        }
        const blob = await git(root, ['hash-object', '-w', '--stdin'], { input: f.buf });
        if (!blob.ok) return { error: 'hash-object: ' + blob.err };
        const cur = await git(root, ['ls-files', '-s', '--', rel], { env });
        const mode = cur.ok && /^(\d{6}) /.test(cur.out) ? cur.out.slice(0, 6) : '100644';
        const up = await git(root, ['update-index', '--add', '--cacheinfo', `${mode === '120000' ? '100644' : mode},${blob.out},${rel}`], { env });
        if (!up.ok) return { error: 'update-index: ' + up.err };
        touched++;
      }
      if (!touched) return { skipped: 'all-ignored' };
      const tree = await git(root, ['write-tree'], { env });
      if (!tree.ok) return { error: 'write-tree: ' + tree.err };
      if (parentSha) {
        const pt = await git(root, ['rev-parse', `${parentSha}^{tree}`]);
        if (pt.ok && pt.out === tree.out) return { skipped: 'no-change' };
      }
      const who = { GIT_AUTHOR_NAME: author || 'kopa', GIT_AUTHOR_EMAIL: email || 'kopa@localhost', GIT_COMMITTER_NAME: 'kopa', GIT_COMMITTER_EMAIL: 'kopa@localhost' };
      const ct = await git(root, ['commit-tree', tree.out, ...(parentSha ? ['-p', parentSha] : []), '-F', '-'], { env: who, input: message });
      if (!ct.ok) return { error: 'commit-tree: ' + ct.err };
      const ur = await git(root, ['update-ref', '-m', 'kopa: change set', `refs/heads/${branch}`, ct.out]);
      if (!ur.ok) return { error: 'update-ref: ' + ur.err };
      return { commit: ct.out, branch };
    } finally {
      try { fs.unlinkSync(idx); } catch (_) {}
      try { fs.unlinkSync(idx + '.lock'); } catch (_) {}
    }
  }

  return { commit, branch, idle: () => chain, detect: async () => { if (repo === undefined) repo = await detect(root); return repo; } };
}

module.exports = { createGitLog };

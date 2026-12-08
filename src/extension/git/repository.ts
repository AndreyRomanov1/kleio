import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import * as path from 'node:path';
import type {
  Commit,
  CommitDetails,
  FileChange,
  Head,
  LogQuery,
  OperationKind,
  OperationState,
  Ref,
  RepositorySnapshot,
  Stash,
} from '../../shared/model';
import type { ConflictFileView } from '../../shared/conflictsProtocol';
import type { RebaseEntry } from '../../shared/rebaseProtocol';
import { GitError, GitRunner } from './gitRunner';
import { hasHunks, parseFilePatch, selectHunks, type FilePatch } from './patch';
import { buildRebaseTodo } from './rebasePlan';
import {
  FIELD,
  RECORD,
  HISTORY_FORMAT,
  LOG_FORMAT,
  parseBlame,
  parseHistory,
  parseHunks,
  parseLog,
  parseNameStatus,
  parseRefs,
  parseStashes,
  parseWorktrees,
  REF_FORMAT,
  STASH_FORMAT,
  type BlameLine,
  type FileHistory,
  type Hunk,
} from './parse';
import { t } from '../../shared/l10n';

const DETAILS_FORMAT = ['%H', '%P', '%an', '%ae', '%at', '%cn', '%ce', '%ct', '%B'].join('%x1f');

function parseDetails(output: string): CommitDetails {
  const [h, parents, an, ae, at, cn, ce, ct, ...message] = output.split(FIELD);
  return {
    hash: h,
    parents: parents ? parents.split(' ') : [],
    authorName: an,
    authorEmail: ae,
    authorDate: Number(at),
    committerName: cn,
    committerEmail: ce,
    commitDate: Number(ct),
    message: message.join(FIELD).trimEnd(),
  };
}

/** Pseudo-revision for files on disk. */
export const WORKTREE = 'WORKTREE';

export interface WorkingChanges {
  tracked: FileChange[];
  untracked: string[];
  conflicted: string[];
}

export interface ReflogEntry {
  hash: string;
  /** When HEAD moved there, unix seconds. */
  date: number;
  /** What moved it, e.g. `rebase (finish): returning to refs/heads/main`. */
  action: string;
  /** Subject of the commit HEAD pointed at. */
  subject: string;
}

/**
 * How a merge, rebase or update ended. `stash-conflicts`: the operation itself is done, but the uncommitted
 * changes stashed for its time came back with conflicts, and their copy is left in the stash.
 */
export type OperationOutcome = 'done' | 'conflicts' | 'stopped' | 'stash-conflicts';

/** Commands that would open an editor for a message take the prepared one instead. */
const NO_EDITOR = { GIT_EDITOR: 'true', GIT_SEQUENCE_EDITOR: 'true' };

export interface LogFilter {
  /** Revisions to show history of; all refs when empty. */
  revisions?: string[];
  /** At most this many newest commits. */
  limit?: number;
  query?: LogQuery;
}

/**
 * Path filters keep the graph connected: `--parents` makes git rewrite parents to the nearest shown commits.
 * `--fixed-strings` makes authors match literally and leaves the regular expression of `-G` alone.
 */
export function queryArgs(query: LogQuery): string[] {
  const args: string[] = [];
  for (const author of query.authors ?? []) args.push(`--author=${author}`);
  if (query.authors?.length) args.push('--fixed-strings', '--regexp-ignore-case');
  if (query.since) args.push(`--since=${query.since}`);
  if (query.until) args.push(`--until=${query.until}`);
  if (query.changes) args.push(query.changesRegex ? `-G${query.changes}` : `-S${query.changes}`);
  if (query.paths?.length) args.push('--parents');
  return args;
}

export class Repository {
  private emptyTree?: Promise<string>;

  private constructor(
    readonly root: string,
    /** The `.git` directory shared by all worktrees. */
    readonly commonDir: string,
    /** The `.git` directory of this worktree. */
    readonly gitDir: string,
    readonly git: GitRunner,
  ) {}

  static async open(folder: string): Promise<Repository | undefined> {
    const probe = new GitRunner(folder);
    let output: string;
    try {
      output = await probe.run([
        'rev-parse',
        '--path-format=absolute',
        '--show-toplevel',
        '--git-common-dir',
        '--git-dir',
      ]);
    } catch {
      return undefined;
    }
    const [root, commonDir, gitDir] = output.trim().split('\n');
    if (!root) return undefined;
    return new Repository(path.normalize(root), commonDir, gitDir, new GitRunner(root));
  }

  get name(): string {
    return path.basename(this.root);
  }

  async snapshot(filter: LogFilter = {}): Promise<RepositorySnapshot> {
    // Not history: git notes are commits of their own, prefetch refs are what `git maintenance` fetched in the
    // background for the next fetch.
    const revisions = filter.revisions?.length
      ? filter.revisions
      : ['--exclude=refs/stash', '--exclude=refs/notes/*', '--exclude=refs/prefetch/*', '--all'];
    const [log, refs, head, worktrees, stashes, operation] = await Promise.all([
      this.git.run([
        'log',
        '--date-order',
        `--format=${LOG_FORMAT}`,
        ...(filter.limit ? [`-n${filter.limit + 1}`] : []),
        ...queryArgs(filter.query ?? {}),
        ...revisions,
        '--',
        ...(filter.query?.paths ?? []),
      ]),
      this.git.run(['for-each-ref', `--format=${REF_FORMAT}`]),
      this.head(),
      this.git.run(['worktree', 'list', '--porcelain']),
      this.git.run(['stash', 'list', `--format=${STASH_FORMAT}`]),
      this.operation(),
    ]);
    const commits = parseLog(log);
    const truncated = filter.limit !== undefined && commits.length > filter.limit;
    return {
      root: this.root,
      head,
      commits: truncated ? commits.slice(0, filter.limit) : commits,
      truncated,
      refs: parseRefs(refs),
      worktrees: parseWorktrees(worktrees, this.root),
      stashes: parseStashes(stashes),
      operation,
    };
  }

  async head(): Promise<Head> {
    const [hash, branch] = await Promise.all([
      this.git.run(['rev-parse', '-q', '--verify', 'HEAD'], { allowExitCodes: [1] }),
      this.git.run(['symbolic-ref', '-q', '--short', 'HEAD'], { allowExitCodes: [1] }),
    ]);
    return { hash: hash.trim() || undefined, branch: branch.trim() || undefined };
  }

  async commitDetails(hash: string): Promise<CommitDetails> {
    const output = await this.git.run(['show', '-s', `--format=${DETAILS_FORMAT}`, hash, '--']);
    return parseDetails(output);
  }

  /** Details of the commits of a range, newest first, in one git run. */
  async commitsDetails(range: string, limit: number): Promise<CommitDetails[]> {
    const output = await this.git.run(['log', `-n${limit}`, `--format=${DETAILS_FORMAT}%x1e`, range, '--']);
    return output
      .split(RECORD)
      .map((record) => record.replace(/^\n/, ''))
      .filter(Boolean)
      .map(parseDetails);
  }

  /** Files changed between two revisions; `left` undefined means an empty tree. */
  async changes(left: string | undefined, right: string): Promise<FileChange[]> {
    const base = left ?? (await this.getEmptyTree());
    const args =
      right === WORKTREE
        ? ['diff', '--name-status', '-M', '-z', base, '--']
        : ['diff', '--name-status', '-M', '-z', base, right, '--'];
    return parseNameStatus(await this.git.run(args));
  }

  /** Files changed and lines added and removed between two commits. */
  async diffStat(left: string, right: string): Promise<DiffStat> {
    return parseShortStat(await this.git.run(['diff', '--shortstat', '-M', left, right, '--']));
  }

  async hunks(left: string | undefined, right: string, change: FileChange): Promise<Hunk[]> {
    const base = left ?? (await this.getEmptyTree());
    const paths = change.oldPath ? [change.oldPath, change.path] : [change.path];
    const revisions = right === WORKTREE ? [base] : [base, right];
    const output = await this.git.run(['diff', '-U0', '-M', '--no-ext-diff', ...revisions, '--', ...paths]);
    return parseHunks(output);
  }

  /**
   * Contents of a file at a revision as a checkout would write them: through its filters, so that a Git LFS
   * file shows its contents, not the pointer. Without the filter program at hand, the contents as stored.
   */
  async showFile(revision: string, filePath: string): Promise<Buffer> {
    const object = `${revision}:${filePath}`;
    try {
      return await this.git.runBuffer(['cat-file', '--filters', object]);
    } catch {
      return this.git.runBuffer(['show', object]);
    }
  }

  async blobHash(revision: string, filePath: string): Promise<string | undefined> {
    const output = await this.git.run(['rev-parse', '-q', '--verify', `${revision}:${filePath}`], {
      allowExitCodes: [1, 128],
    });
    return output.trim() || undefined;
  }

  async worktreeBlobHash(filePath: string): Promise<string | undefined> {
    try {
      return (await this.git.run(['hash-object', '--', filePath])).trim() || undefined;
    } catch {
      return undefined;
    }
  }

  async revParse(revision: string): Promise<string | undefined> {
    const output = await this.git.run(['rev-parse', '-q', '--verify', `${revision}^{commit}`], {
      allowExitCodes: [1, 128],
    });
    return output.trim() || undefined;
  }

  async aheadBehind(left: string, right: string): Promise<{ ahead: number; behind: number }> {
    const output = await this.git.run(['rev-list', '--left-right', '--count', `${left}...${right}`]);
    const [ahead, behind] = output.trim().split(/\s+/).map(Number);
    return { ahead, behind };
  }

  /** Commits of `branch` absent from `upstream` even as an equivalent patch (e.g. after a rebase). */
  async uniqueCommits(upstream: string, branch: string): Promise<string[]> {
    const output = await this.git.run(['cherry', upstream, branch]);
    return output
      .split('\n')
      .filter((line) => line.startsWith('+ '))
      .map((line) => line.slice(2));
  }

  /**
   * Blames a file at a revision, or the given unsaved contents of the working file when `revision` is omitted.
   */
  async blame(
    filePath: string,
    options: { revision?: string; contents?: string; ignoreFormatting?: boolean } = {},
  ): Promise<BlameLine[]> {
    const args = ['blame', '--porcelain'];
    // Whitespace changes and lines moved within the file keep their original author.
    if (options.ignoreFormatting) args.push('-w', '-M');
    if (options.revision) args.push(options.revision);
    else if (options.contents !== undefined) args.push('--contents', '-');
    args.push('--', filePath);
    return parseBlame(await this.git.run(args, { input: options.contents }));
  }

  /** Commits that changed the file, following renames. */
  async fileHistory(filePath: string): Promise<FileHistory> {
    const output = await this.git.run([
      'log',
      '--follow',
      '--name-status',
      `--format=${HISTORY_FORMAT}`,
      '--',
      filePath,
    ]);
    return parseHistory(output);
  }

  /** Commits that changed anything inside a folder. */
  async folderHistory(folder: string): Promise<FileHistory> {
    const output = await this.git.run(['log', `--format=${HISTORY_FORMAT}`, '--', folder || '.']);
    return parseHistory(output);
  }

  /** Commits that changed the given lines (1-based, inclusive) of the file. */
  async lineHistory(filePath: string, start: number, end: number): Promise<FileHistory> {
    const output = await this.git.run(['log', `-L${start},${end}:${filePath}`, `--format=${HISTORY_FORMAT}`]);
    return parseHistory(output);
  }

  /** Uncommitted changes relative to HEAD, unversioned files and files with merge conflicts. */
  async workingChanges(): Promise<WorkingChanges> {
    const hasHead = (await this.head()).hash !== undefined;
    const [tracked, untracked, conflicted] = await Promise.all([
      hasHead
        ? this.changes('HEAD', WORKTREE)
        : this.git.run(['diff', '--cached', '--name-status', '-z']).then(parseNameStatus),
      this.git.run(['ls-files', '--others', '--exclude-standard', '-z']),
      this.git.run(['diff', '--name-only', '--diff-filter=U', '-z']),
    ]);
    return {
      tracked,
      untracked: untracked.split('\0').filter(Boolean),
      conflicted: conflicted.split('\0').filter(Boolean),
    };
  }

  /**
   * Uncommitted changes of a tracked file against HEAD, split into hunks without context lines, so that every
   * change the diff editor shows is a hunk of its own (with context, git glues changes a few lines apart).
   */
  async workingPatch(filePath: string): Promise<FilePatch> {
    return parseFilePatch(
      await this.git.run(['diff', '--no-ext-diff', '--no-color', '-U0', 'HEAD', '--', filePath]),
    );
  }

  /**
   * Commits only the given files, leaving other changes (staged or not) as they are. Unversioned files are
   * added with intent-to-add first, so that `commit --only` picks them up.
   *
   * With `hunks`, parts of files are committed: the commit is built in a temporary index from HEAD, the whole
   * files and the chosen hunks are put there, and `git commit` (with its hooks) commits that index. The index
   * of the user is then brought up to date only for the committed paths.
   */
  async commitFiles(options: {
    message: string;
    paths: string[];
    untracked: string[];
    amend: boolean;
    /** File → keys of the hunks to commit, for files committed in part. */
    hunks?: Record<string, string[]>;
  }): Promise<void> {
    const partial = Object.entries(options.hunks ?? {});
    const state = await this.operation();
    if (state && state.kind !== 'rebase') {
      // git refuses a partial commit while it merges: the checked files join what the operation has staged.
      if (partial.length)
        throw new Error(
          t(
            'A {0} is committed with whole files: git does not commit a part of the changes during it.',
            state.kind,
          ),
        );
      const whole = [...options.paths, ...options.untracked];
      if (whole.length) await this.git.run(['add', '-A', '--', ...whole]);
      return this.commitIndex(options.message, options.amend);
    }
    if (partial.length) return this.commitParts(options, partial);
    if (options.untracked.length) await this.git.run(['add', '--intent-to-add', '--', ...options.untracked]);
    const args = ['commit', '--only', '--cleanup=whitespace', '-F', '-'];
    if (options.amend) args.push('--amend');
    const paths = [...options.paths, ...options.untracked];
    if (paths.length) args.push('--', ...paths);
    await this.git.run(args, { input: options.message });
  }

  private async commitParts(
    options: { message: string; paths: string[]; untracked: string[]; amend: boolean },
    partial: [string, string[]][],
  ): Promise<void> {
    const patches = await Promise.all(
      partial.map(async ([filePath, keys]) => {
        const patch = await this.workingPatch(filePath);
        if (!hasHunks(patch, keys))
          throw new Error(t('File {0} has changed: check the chosen hunks and commit again.', filePath));
        return selectHunks(patch, keys);
      }),
    );
    const indexFile = path.join(this.gitDir, 'kleio-commit-index');
    const env = { GIT_INDEX_FILE: indexFile };
    await rm(indexFile, { force: true });
    try {
      await this.git.run(['read-tree', 'HEAD'], { env });
      const whole = [...options.paths, ...options.untracked];
      if (whole.length) await this.git.run(['add', '-A', '--', ...whole], { env });
      for (const patch of patches) {
        await this.git.run(['apply', '--cached', '--unidiff-zero', '--whitespace=nowarn', '-'], {
          env,
          input: patch,
        });
      }
      const args = ['commit', '--cleanup=whitespace', '-F', '-'];
      if (options.amend) args.push('--amend');
      await this.git.run(args, { env, input: options.message });
    } finally {
      await rm(indexFile, { force: true });
    }
    const committed = [...options.paths, ...options.untracked, ...partial.map(([p]) => p)];
    await this.git.run(['reset', '-q', '--', ...committed]);
  }

  /**
   * The message git has prepared for the next commit: of a merge, cherry-pick or revert (`MERGE_MSG`), of a
   * squash merge (`SQUASH_MSG`), or the `commit.template`. Comment lines are left out, as git's editor does.
   */
  async preparedMessage(): Promise<string | undefined> {
    const read = (file: string) => readFile(file, 'utf8').catch(() => undefined);
    let text =
      (await read(path.join(this.gitDir, 'MERGE_MSG'))) ?? (await read(path.join(this.gitDir, 'SQUASH_MSG')));
    if (text === undefined) {
      const template = (
        await this.git.run(['config', '--path', 'commit.template'], { allowExitCodes: [1] })
      ).trim();
      if (template) text = await read(path.resolve(this.root, template));
    }
    if (text === undefined) return undefined;
    const configured = (await this.git.run(['config', 'core.commentChar'], { allowExitCodes: [1] })).trim();
    const comment = configured && configured !== 'auto' ? configured : '#';
    const message = text
      .split('\n')
      .filter((line) => !line.startsWith(comment))
      .join('\n')
      .trim();
    return message || undefined;
  }

  /** Staged changes of a file, split into hunks without context lines as {@link workingPatch} does. */
  async stagedPatch(filePath: string): Promise<FilePatch> {
    return parseFilePatch(
      await this.git.run(['diff', '--cached', '--no-ext-diff', '--no-color', '-U0', '--', filePath]),
    );
  }

  /** Changes of a file not staged yet: the working tree against the index. */
  async unstagedPatch(filePath: string): Promise<FilePatch> {
    return parseFilePatch(await this.git.run(['diff', '--no-ext-diff', '--no-color', '-U0', '--', filePath]));
  }

  /** Paths with staged changes and paths with changes not staged yet. */
  async stagingState(): Promise<{ staged: Set<string>; unstaged: Set<string> }> {
    const [staged, unstaged] = await Promise.all([
      this.git.run(['diff', '--cached', '--name-only', '--no-renames', '-z']),
      this.git.run(['diff', '--name-only', '--no-renames', '-z']),
    ]);
    const set = (output: string) => new Set(output.split('\0').filter(Boolean));
    return { staged: set(staged), unstaged: set(unstaged) };
  }

  /** Stages files as they are on disk, including deletions and new files, or takes them out of the index. */
  async stage(paths: string[], value: boolean): Promise<void> {
    if (!paths.length) return;
    if (value) await this.git.run(['add', '-A', '--', ...paths]);
    else await this.git.run(['reset', '-q', '--', ...paths]);
  }

  /** Stages hunks of {@link unstagedPatch}, or unstages hunks of {@link stagedPatch}. */
  async stageHunks(filePath: string, keys: string[], value: boolean): Promise<void> {
    const patch = value ? await this.unstagedPatch(filePath) : await this.stagedPatch(filePath);
    if (!hasHunks(patch, keys))
      throw new Error(t('File {0} has changed: refresh the list and try again.', filePath));
    const args = ['apply', '--cached', '--unidiff-zero', '--whitespace=nowarn'];
    if (!value) args.push('-R');
    await this.git.run([...args, '-'], { input: selectHunks(patch, keys, !value) });
  }

  /** Commits what is staged, as plain `git commit` does. */
  async commitIndex(message: string, amend: boolean): Promise<void> {
    const args = ['commit', '--cleanup=whitespace', '-F', '-'];
    if (amend) args.push('--amend');
    await this.git.run(args, { input: message });
  }

  /**
   * Discards the given hunks of a file in the working tree, keeping its other changes. The hunks are those of
   * {@link workingPatch}, or of {@link unstagedPatch} with `unstagedOnly`.
   */
  async rollbackHunks(filePath: string, keys: string[], unstagedOnly = false): Promise<void> {
    const patch = unstagedOnly ? await this.unstagedPatch(filePath) : await this.workingPatch(filePath);
    if (!hasHunks(patch, keys))
      throw new Error(t('File {0} has changed: refresh the list and roll back again.', filePath));
    await this.git.run(['apply', '-R', '--unidiff-zero', '--whitespace=nowarn', '-'], {
      input: selectHunks(patch, keys, true),
    });
  }

  /**
   * Discards changes of tracked files. Files absent from HEAD (added, or the new name of a rename) are only
   * taken out of the index: `git restore` would delete them from the disk for good, so the caller moves them
   * to the trash as it does with untracked files.
   */
  async rollback(paths: string[], added: string[] = []): Promise<void> {
    if (added.length) await this.git.run(['rm', '--cached', '-q', '--', ...added]);
    if (paths.length)
      await this.git.run(['restore', '--source=HEAD', '--staged', '--worktree', '--', ...paths]);
  }

  async stashSave(message: string, includeUntracked: boolean, paths?: string[]): Promise<void> {
    const args = ['stash', 'push'];
    if (includeUntracked) args.push('--include-untracked');
    if (message.trim()) args.push('-m', message.trim());
    if (paths?.length) args.push('--', ...paths);
    await this.git.run(args);
  }

  async stashApply(selector: string, pop: boolean): Promise<void> {
    await this.git.run(['stash', pop ? 'pop' : 'apply', selector]);
  }

  async stashDrop(selector: string): Promise<void> {
    await this.git.run(['stash', 'drop', selector]);
  }

  async stashes(): Promise<Stash[]> {
    return parseStashes(await this.git.run(['stash', 'list', `--format=${STASH_FORMAT}`]));
  }

  /** The merge, rebase, cherry-pick or revert this worktree is in the middle of, if any. */
  async operation(): Promise<OperationState | undefined> {
    const read = (file: string) =>
      readFile(path.join(this.gitDir, file), 'utf8').then(
        (text) => text.trim(),
        () => undefined,
      );
    const [rebaseMerge, rebaseApply, merge, pick, revert] = await Promise.all([
      read('rebase-merge/head-name'),
      read('rebase-apply/head-name'),
      read('MERGE_HEAD'),
      read('CHERRY_PICK_HEAD'),
      read('REVERT_HEAD'),
    ]);
    let state: Omit<OperationState, 'conflicted'> | undefined;
    if (rebaseMerge !== undefined || rebaseApply !== undefined) {
      const dir = rebaseMerge !== undefined ? 'rebase-merge' : 'rebase-apply';
      const [onto, step, total, stopped, rebaseHead] = await Promise.all([
        read(`${dir}/onto`),
        read(dir === 'rebase-merge' ? `${dir}/msgnum` : `${dir}/next`),
        read(dir === 'rebase-merge' ? `${dir}/end` : `${dir}/last`),
        read(`${dir}/stopped-sha`),
        read('REBASE_HEAD'),
      ]);
      const headName = rebaseMerge ?? rebaseApply;
      state = {
        kind: 'rebase',
        branch: headName?.startsWith('refs/heads/') ? headName.slice('refs/heads/'.length) : undefined,
        onto,
        step: step ? Number(step) : undefined,
        total: total ? Number(total) : undefined,
        stoppedAt: stopped || rebaseHead || undefined,
      };
    } else if (merge !== undefined) {
      state = { kind: 'merge', onto: merge.split('\n')[0] };
    } else if (pick !== undefined) {
      state = { kind: 'cherry-pick', onto: pick };
    } else if (revert !== undefined) {
      state = { kind: 'revert', onto: revert };
    }
    if (!state) return undefined;
    const conflicted = await this.git.run(['diff', '--name-only', '--diff-filter=U', '-z']);
    return { ...state, conflicted: conflicted.split('\0').filter(Boolean) };
  }

  /**
   * Merges a revision into the current branch. Uncommitted changes are stashed for the time of the merge and
   * brought back after it, as Rider does.
   */
  merge(
    revision: string,
    options: { noFastForward?: boolean; fastForwardOnly?: boolean; squash?: boolean } = {},
  ): Promise<OperationOutcome> {
    const args = ['merge', '--autostash'];
    if (options.noFastForward) args.push('--no-ff');
    if (options.fastForwardOnly) args.push('--ff-only');
    if (options.squash) args.push('--squash');
    return this.runOperation([...args, revision]);
  }

  /**
   * Rebases the current branch — or `branch`, checking it out first — onto a revision, stashing uncommitted
   * changes for the time of it.
   */
  async rebase(
    onto: string,
    branch?: string,
    options: { updateRefs?: boolean } = {},
  ): Promise<OperationOutcome> {
    const updateRefs = options.updateRefs && (await this.git.atLeast(2, 38)) ? ['--update-refs'] : [];
    return this.runOperation(['rebase', '--autostash', ...updateRefs, onto, ...(branch ? [branch] : [])]);
  }

  /**
   * Local branches pointing at the given commits that a rebase of them would move along, as `--update-refs`
   * of git does: a stack of branches each made on top of the previous one. A branch checked out in a worktree,
   * the current one included, stays: moving it would leave that worktree with changes nobody made.
   */
  async stackedBranches(hashes: readonly string[]): Promise<Map<string, string[]>> {
    const result = new Map<string, string[]>();
    if (!(await this.git.atLeast(2, 38))) return result;
    const wanted = new Set(hashes);
    const output = await this.git.run([
      'for-each-ref',
      '--format=%(objectname)%00%(refname:short)%00%(worktreepath)',
      'refs/heads',
    ]);
    for (const line of output.split('\n')) {
      const [hash, name, worktree] = line.split('\0');
      if (!name || worktree || !wanted.has(hash)) continue;
      result.set(hash, [...(result.get(hash) ?? []), name]);
    }
    return result;
  }

  /**
   * Rewrites the commits after `base` (all of them up to the root when undefined) as planned in the dialog.
   * The todo list and the new messages are prepared up front, so git never opens an editor; they are kept in
   * the git directory, as the rebase may stop for conflicts or an edit and go on later.
   */
  async interactiveRebase(
    base: string | undefined,
    entries: RebaseEntry[],
    options: { updateRefs?: boolean } = {},
  ): Promise<OperationOutcome> {
    const branches = options.updateRefs
      ? await this.stackedBranches(entries.map((e) => e.hash))
      : new Map<string, string[]>();
    const originals = new Map<string, string>();
    for (const entry of entries) originals.set(entry.hash, (await this.commitDetails(entry.hash)).message);
    const dir = path.join(this.gitDir, 'kleio-rebase');
    await rm(dir, { recursive: true, force: true });
    await mkdir(dir, { recursive: true });
    const { todo, messages } = buildRebaseTodo(
      entries,
      originals,
      (name) => path.join(dir, name),
      branches,
      !(await this.git.atLeast(2, 36)),
    );
    for (const [name, message] of messages) await writeFile(path.join(dir, name), message + '\n', 'utf8');
    const todoFile = path.join(dir, 'todo.txt');
    await writeFile(todoFile, todo, 'utf8');
    // Shell builtins only: external tools like `cp` may not start inside the editor's environment (an AppImage
    // puts its own libraries first), and git for Windows has the same shell.
    const source = `'${todoFile.replace(/\\/g, '/').replace(/'/g, `'\\''`)}'`;
    const copyTodo = `copy() { while IFS= read -r line || [ -n "$line" ]; do printf '%s\\n' "$line"; done < ${source} > "$1"; }; copy`;
    return this.runOperation(['rebase', '-i', '--autostash', '--no-autosquash', base ?? '--root'], {
      GIT_SEQUENCE_EDITOR: copyTodo,
    });
  }

  /** Commits after `base` (from the root when undefined) up to HEAD, oldest first, with full messages. */
  async rebaseRange(base: string | undefined): Promise<{ commits: CommitDetails[]; merges: number }> {
    const range = base ? `${base}..HEAD` : 'HEAD';
    const [hashes, merges] = await Promise.all([
      this.git.run(['rev-list', '--reverse', '--no-merges', range]),
      this.git.run(['rev-list', '--count', '--merges', range]),
    ]);
    const commits = await Promise.all(
      hashes
        .split('\n')
        .filter(Boolean)
        .map((hash) => this.commitDetails(hash)),
    );
    return { commits, merges: Number(merges.trim()) };
  }

  /** Files with unresolved conflicts and which of the three versions (base, ours, theirs) each one has. */
  async conflicts(): Promise<ConflictFileView[]> {
    const output = await this.git.run(['ls-files', '--unmerged', '-z']);
    const files = new Map<string, ConflictFileView>();
    for (const record of output.split('\0')) {
      const tab = record.indexOf('\t');
      if (tab < 0) continue;
      const stage = record.slice(0, tab).split(' ')[2];
      const filePath = record.slice(tab + 1);
      let file = files.get(filePath);
      if (!file) files.set(filePath, (file = { path: filePath, base: false, ours: false, theirs: false }));
      if (stage === '1') file.base = true;
      if (stage === '2') file.ours = true;
      if (stage === '3') file.theirs = true;
    }
    return [...files.values()].sort((a, b) => a.path.localeCompare(b.path));
  }

  /** Resolves conflicts by taking one side; a side without the file resolves to deleting it. */
  async resolveConflicts(files: ConflictFileView[], side: 'ours' | 'theirs'): Promise<void> {
    const take = files.filter((f) => f[side]).map((f) => f.path);
    const remove = files.filter((f) => !f[side]).map((f) => f.path);
    if (take.length) {
      await this.git.run(['checkout', `--${side}`, '--', ...take]);
      await this.markResolved(take);
    }
    if (remove.length) await this.git.run(['rm', '--quiet', '--', ...remove]);
  }

  /**
   * Marks files as resolved with their current contents in the working tree. Outside of an operation the
   * conflicts come from bringing back stashed changes, which stay uncommitted, so the files are not staged.
   */
  async markResolved(paths: string[]): Promise<void> {
    if (!paths.length) return;
    if (await this.operation()) await this.git.run(['add', '--', ...paths]);
    else await this.git.run(['reset', '-q', '--', ...paths]);
  }

  /**
   * The tree of an old version of a branch moved onto a new base, without touching the working tree: what
   * the old changes look like on top of what they are now based on. Compared with the new head, it shows
   * only what the author changed, not what came with the rebase. Undefined when the old changes conflict
   * with the new base.
   */
  async rebasedTree(oldBase: string, oldHead: string, newBase: string): Promise<string | undefined> {
    const output = await this.git.run(
      ['merge-tree', '--write-tree', '--no-messages', `--merge-base=${oldBase}`, newBase, oldHead],
      { allowExitCodes: [1] },
    );
    const [tree, ...conflicts] = output.trim().split('\n');
    return conflicts.length ? undefined : tree;
  }

  /** Commits as an mbox patch, in the given order, to be applied elsewhere with `git am`. */
  async formatPatch(hashes: string[]): Promise<string> {
    const parts = [];
    for (const hash of hashes) parts.push(await this.git.run(['format-patch', '-1', '--stdout', hash]));
    return parts.join('');
  }

  /**
   * Applies a patch file: `commits` replays the commits of an mbox patch with `git am`, otherwise the changes
   * land in the working tree and the index, with conflict markers where they do not fit.
   */
  async applyPatch(file: string, commits: boolean): Promise<void> {
    if (!commits) {
      await this.git.run(['apply', '--3way', '--whitespace=nowarn', file]);
      return;
    }
    try {
      await this.git.run(['am', '--3way', '--quiet', file], { env: NO_EDITOR });
    } catch (error) {
      await this.git.run(['am', '--abort']).catch(() => undefined);
      throw error;
    }
  }

  /** Whether `ancestor` is reachable from `descendant`. */
  async isAncestor(ancestor: string, descendant: string): Promise<boolean> {
    try {
      await this.git.run(['merge-base', '--is-ancestor', ancestor, descendant]);
      return true;
    } catch (error) {
      if (error instanceof GitError && error.exitCode === 1) return false;
      throw error;
    }
  }

  /** How many of the commits after `base` up to HEAD are already on some remote branch. */
  async publishedCount(base: string | undefined): Promise<number> {
    const range = base ? `${base}..HEAD` : 'HEAD';
    const [all, local] = await Promise.all([
      this.git.run(['rev-list', '--count', range]),
      this.git.run(['rev-list', '--count', range, '--not', '--remotes']),
    ]);
    return Number(all.trim()) - Number(local.trim());
  }

  /** Reverts a commit; `mainline` is the parent number a merge commit is reverted relative to. */
  revert(hash: string, mainline?: number): Promise<OperationOutcome> {
    return this.runOperation(['revert', '--no-edit', ...(mainline ? ['-m', String(mainline)] : []), hash]);
  }

  /** Applies commits in the given order; a stop for conflicts leaves the rest to `--continue`. */
  cherryPick(...hashes: string[]): Promise<OperationOutcome> {
    return this.runOperation(['cherry-pick', ...hashes]);
  }

  /** Goes on with the stopped operation once its conflicts are resolved, keeping the prepared message. */
  async continueOperation(kind: OperationKind): Promise<OperationOutcome> {
    return this.runOperation([kind, '--continue']);
  }

  /** Skips the commit the rebase or cherry-pick stopped at. */
  skipOperation(kind: OperationKind): Promise<OperationOutcome> {
    return this.runOperation([kind, '--skip']);
  }

  async abortOperation(kind: OperationKind): Promise<void> {
    await this.git.run([kind, '--abort'], { env: NO_EDITOR });
  }

  /**
   * Runs a command that may stop half-way. A stop for conflicts or for an edit is a normal outcome, not an
   * error; any other failure, e.g. local changes in the way, is thrown.
   */
  pull(signal?: AbortSignal, args: string[] = []): Promise<OperationOutcome> {
    return this.runOperation(['pull', ...args], {}, signal);
  }

  private async runOperation(
    args: string[],
    env: NodeJS.ProcessEnv = {},
    signal?: AbortSignal,
  ): Promise<OperationOutcome> {
    try {
      const editor = args[0] === 'pull' ? { GIT_MERGE_AUTOEDIT: 'no' } : NO_EDITOR;
      await this.git.run(args, { env: { ...editor, ...env }, signal });
    } catch (error) {
      if (!(error instanceof GitError)) throw error;
      const state = await this.operation();
      if (state?.conflicted.length) return 'conflicts';
      throw error;
    }
    const state = await this.operation();
    if (state) return state.conflicted.length ? 'conflicts' : 'stopped';
    // git exits with 0 when the autostash does not apply cleanly.
    return (await this.conflicts()).length ? 'stash-conflicts' : 'done';
  }

  /** Drops the newest stash left by `--autostash`, once its changes are back in the working tree. */
  async dropAutostash(): Promise<boolean> {
    const entry = (await this.stashes()).find((s) => s.message === 'autostash');
    if (!entry) return false;
    await this.stashDrop(entry.selector);
    return true;
  }

  /**
   * Moves a branch that is not checked out to a new commit, but only if it still points where it did when
   * the caller looked at it.
   */
  async moveBranch(branch: string, to: string, from: string): Promise<void> {
    await this.git.run(['update-ref', '-m', `kleio: update ${branch}`, `refs/heads/${branch}`, to, from]);
  }

  /**
   * The latest states of a branch (of HEAD when detached), newest first: where it pointed and what moved it
   * there. The reflog of HEAD would also list checkouts, which move HEAD between branches, not the branch.
   */
  async reflog(branch?: string, limit = 50): Promise<ReflogEntry[]> {
    const ref = branch ? `refs/heads/${branch}` : 'HEAD';
    const output = await this.git.run(
      ['log', '-g', `-n${limit}`, '--date=unix', '--format=%H%x1f%gd%x1f%gs%x1f%s%x1e', ref, '--'],
      { allowExitCodes: [128] },
    );
    return output
      .split(RECORD)
      .map((record) => record.replace(/^\n/, ''))
      .filter(Boolean)
      .map((record) => {
        const [hash, selector, action, subject] = record.split(FIELD);
        const date = /\{(\d+)\}/.exec(selector)?.[1];
        return { hash, date: date ? Number(date) : 0, action, subject: subject ?? '' };
      });
  }

  async reset(revision: string, mode: 'soft' | 'mixed' | 'hard' | 'keep'): Promise<void> {
    await this.git.run(['reset', `--${mode}`, revision]);
  }

  /** Commits of `branch` not yet on its remote: after `upstream`, or after every remote branch when it has none. */
  async outgoing(branch: string, upstream: string | undefined): Promise<Commit[]> {
    const range = upstream ? [`${upstream}..${branch}`] : [branch, '--not', '--remotes'];
    return parseLog(await this.git.run(['log', `--format=${LOG_FORMAT}`, '-n500', ...range, '--']));
  }

  async lastCommitMessage(): Promise<string> {
    return (await this.git.run(['log', '-1', '--format=%B'])).trimEnd();
  }

  /** Subjects of the latest commits by the configured user, for the commit message history. */
  async recentMessages(limit = 30): Promise<string[]> {
    const email = (await this.git.run(['config', 'user.email'], { allowExitCodes: [1] })).trim();
    const args = ['log', `-n${limit}`, '--format=%B%x1e'];
    if (email) args.push(`--author=${email}`);
    const output = await this.git.run(args);
    return output
      .split(RECORD)
      .map((m) => m.trim())
      .filter(Boolean);
  }

  /** Local branches whose commits are all in `target`. */
  async mergedBranches(target: string): Promise<string[]> {
    const output = await this.git.run(['branch', '--merged', target, '--format=%(refname:short)']);
    return output.split('\n').filter(Boolean);
  }

  async refs(): Promise<Ref[]> {
    return parseRefs(await this.git.run(['for-each-ref', `--format=${REF_FORMAT}`]));
  }

  private getEmptyTree(): Promise<string> {
    this.emptyTree ??= this.git
      .run(['hash-object', '-t', 'tree', '--stdin'], { input: '' })
      .then((h) => h.trim());
    return this.emptyTree;
  }
}

/** git refuses to pull over uncommitted changes (messages are in English: git runs with LC_ALL=C). */
export function localChangesInTheWay(error: unknown): boolean {
  const message = error instanceof Error ? error.message : '';
  return /local changes to the following files would be overwritten|cannot pull with rebase: (You have unstaged changes|Your index contains uncommitted changes)/.test(
    message,
  );
}

export interface DiffStat {
  files: number;
  added: number;
  removed: number;
}

/** Reads `git diff --shortstat`: ` 3 files changed, 10 insertions(+), 2 deletions(-)`, parts left out when 0. */
export function parseShortStat(output: string): DiffStat {
  const count = (pattern: RegExp) => Number(pattern.exec(output)?.[1] ?? 0);
  return {
    files: count(/(\d+) files? changed/),
    added: count(/(\d+) insertions?\(\+\)/),
    removed: count(/(\d+) deletions?\(-\)/),
  };
}

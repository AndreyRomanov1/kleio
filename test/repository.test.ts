import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { UNCOMMITTED } from '../src/extension/git/parse';
import { parseShortStat, Repository, WORKTREE } from '../src/extension/git/repository';
import type { LogQuery } from '../src/shared/model';

let work: string;

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'T',
      GIT_AUTHOR_EMAIL: 't@x',
      GIT_COMMITTER_NAME: 'T',
      GIT_COMMITTER_EMAIL: 't@x',
    },
  });
}

function commitFile(cwd: string, file: string, content: string, message: string): void {
  writeFileSync(path.join(cwd, file), content);
  git(cwd, 'add', file);
  git(cwd, 'commit', '-q', '-m', message);
}

beforeAll(() => {
  work = mkdtempSync(path.join(tmpdir(), 'kleio-repo-'));
});

afterAll(() => {
  rmSync(work, { recursive: true, force: true });
});

describe('Repository', () => {
  it('detects a branch that was rebased on the server as having no unique commits', async () => {
    const server = path.join(work, 'server.git');
    const local = path.join(work, 'local');
    const other = path.join(work, 'other');
    git(work, 'init', '-q', '--bare', '-b', 'main', server);
    git(work, 'clone', '-q', server, local);
    commitFile(local, 'base.txt', 'base\n', 'base');
    git(local, 'push', '-q', 'origin', 'main');
    git(local, 'checkout', '-q', '-b', 'feature');
    commitFile(local, 'f1.txt', 'one\n', 'feature 1');
    commitFile(local, 'f2.txt', 'two\n', 'feature 2');
    git(local, 'push', '-q', '-u', 'origin', 'feature');

    git(work, 'clone', '-q', server, other);
    commitFile(other, 'main.txt', 'main\n', 'main moves on');
    git(other, 'push', '-q', 'origin', 'main');
    git(other, 'checkout', '-q', 'feature');
    git(other, 'rebase', '-q', 'origin/main');
    git(other, 'push', '-q', '--force', 'origin', 'feature');

    git(local, 'fetch', '-q');
    const repository = (await Repository.open(local))!;

    expect(await repository.aheadBehind('feature', 'origin/feature')).toEqual({ ahead: 2, behind: 3 });
    expect(await repository.uniqueCommits('origin/feature', 'feature')).toEqual([]);

    commitFile(local, 'local.txt', 'mine\n', 'local only');
    const unique = await repository.uniqueCommits('origin/feature', 'feature');
    expect(unique).toHaveLength(1);
    expect(unique[0]).toBe(git(local, 'rev-parse', 'HEAD').trim());

    const snapshot = await repository.snapshot();
    expect(snapshot.head.branch).toBe('feature');
    expect(snapshot.refs.find((r) => r.name === 'feature')).toMatchObject({ ahead: 3, behind: 3 });
  });

  it('lists changes and hunks of a commit, of a root commit and against the working tree', async () => {
    const dir = path.join(work, 'changes');
    git(work, 'init', '-q', '-b', 'main', dir);
    commitFile(dir, 'a.txt', 'a\nb\nc\n', 'root');
    commitFile(dir, 'a.txt', 'a\nB\nc\n', 'change b');
    const repository = (await Repository.open(dir))!;
    const head = await repository.commitDetails('HEAD');

    expect(await repository.changes(undefined, head.parents[0])).toEqual([{ status: 'A', path: 'a.txt' }]);
    expect(await repository.changes(head.parents[0], head.hash)).toEqual([{ status: 'M', path: 'a.txt' }]);
    expect(await repository.hunks(head.parents[0], head.hash, { status: 'M', path: 'a.txt' })).toEqual([
      { oldStart: 2, oldLines: 1, newStart: 2, newLines: 1 },
    ]);

    writeFileSync(path.join(dir, 'a.txt'), 'a\nB\nc\nd\n');
    expect(await repository.changes('HEAD', WORKTREE)).toEqual([{ status: 'M', path: 'a.txt' }]);
    expect(await repository.blobHash('HEAD', 'a.txt')).not.toBe(await repository.worktreeBlobHash('a.txt'));
  });

  it('blames unsaved contents and follows a file through a rename in its history', async () => {
    const dir = path.join(work, 'history');
    git(work, 'init', '-q', '-b', 'main', dir);
    commitFile(dir, 'old.txt', 'one\ntwo\nthree\n', 'add');
    git(dir, 'mv', 'old.txt', 'new.txt');
    git(dir, 'commit', '-q', '-m', 'rename');
    commitFile(dir, 'new.txt', 'one\nTWO\nthree\n', 'change two');
    const repository = (await Repository.open(dir))!;

    const blame = await repository.blame('new.txt', { contents: 'one\nTWO\nthree\nfour\n' });
    expect(blame.map((l) => (l.commit.hash === UNCOMMITTED ? 'uncommitted' : l.commit.summary))).toEqual([
      'add',
      'change two',
      'add',
      'uncommitted',
    ]);
    expect(blame[0].commit.filename).toBe('old.txt');

    const history = await repository.fileHistory('new.txt');
    expect(history.commits.map((c) => c.subject)).toEqual(['change two', 'rename', 'add']);
    expect(history.paths[history.commits[2].hash]).toBe('old.txt');

    const lines = await repository.lineHistory('new.txt', 2, 2);
    expect(lines.commits.map((c) => c.subject)).toEqual(['change two', 'add']);
    expect(lines.paths[lines.commits[1].hash]).toBe('old.txt');
  });

  it('commits only selected files, including a new one, and rolls back the rest', async () => {
    const dir = path.join(work, 'commit');
    git(work, 'init', '-q', '-b', 'main', dir);
    git(dir, 'config', 'user.name', 'T');
    git(dir, 'config', 'user.email', 't@x');
    commitFile(dir, 'a.txt', 'a\n', 'init');
    commitFile(dir, 'b.txt', 'b\n', 'init b');
    writeFileSync(path.join(dir, 'a.txt'), 'a2\n');
    writeFileSync(path.join(dir, 'b.txt'), 'b2\n');
    writeFileSync(path.join(dir, 'new.txt'), 'n\n');
    writeFileSync(path.join(dir, 'other.txt'), 'o\n');
    const repository = (await Repository.open(dir))!;

    const before = await repository.workingChanges();
    expect(before.tracked.map((c) => c.path)).toEqual(['a.txt', 'b.txt']);
    expect(before.untracked).toEqual(['new.txt', 'other.txt']);

    await repository.commitFiles({
      message: 'only a and new\n\nbody',
      paths: ['a.txt'],
      untracked: ['new.txt'],
      amend: false,
    });
    expect(git(dir, 'show', '--name-only', '--format=%s', 'HEAD').trim().split('\n')).toEqual([
      'only a and new',
      '',
      'a.txt',
      'new.txt',
    ]);
    const after = await repository.workingChanges();
    expect(after.tracked.map((c) => c.path)).toEqual(['b.txt']);
    expect(after.untracked).toEqual(['other.txt']);

    await repository.commitFiles({ message: 'renamed message', paths: [], untracked: [], amend: true });
    expect(await repository.lastCommitMessage()).toBe('renamed message');
    expect((await repository.workingChanges()).tracked.map((c) => c.path)).toEqual(['b.txt']);

    await repository.rollback(['b.txt']);
    expect((await repository.workingChanges()).tracked).toEqual([]);
    expect(await repository.recentMessages()).toEqual(['renamed message', 'init b', 'init']);
  });

  it('commits chosen hunks of a file and keeps the rest and the staged changes of others', async () => {
    const dir = path.join(work, 'hunks');
    git(work, 'init', '-q', '-b', 'main', dir);
    git(dir, 'config', 'user.name', 'T');
    git(dir, 'config', 'user.email', 't@x');
    const lines = Array.from({ length: 20 }, (_, i) => `line ${i + 1}`);
    commitFile(dir, 'a.txt', lines.join('\n') + '\n', 'init');
    commitFile(dir, 'staged.txt', 's\n', 'staged');
    const changed = [...lines];
    changed[1] = 'line 2 changed';
    changed[6] = 'line 7 changed';
    changed[17] = 'line 18 changed';
    writeFileSync(path.join(dir, 'a.txt'), changed.join('\n') + '\n');
    writeFileSync(path.join(dir, 'staged.txt'), 's staged\n');
    git(dir, 'add', 'staged.txt');
    writeFileSync(path.join(dir, 'new.txt'), 'new\n');
    const repository = (await Repository.open(dir))!;

    const patch = await repository.workingPatch('a.txt');
    expect(patch.hunks).toHaveLength(3);
    await repository.commitFiles({
      message: 'lines 7 and 18',
      paths: [],
      untracked: ['new.txt'],
      amend: false,
      hunks: { 'a.txt': [patch.hunks[1].key, patch.hunks[2].key] },
    });

    expect(git(dir, 'show', 'HEAD:a.txt').split('\n')[1]).toBe('line 2');
    expect(git(dir, 'show', 'HEAD:a.txt').split('\n')[6]).toBe('line 7 changed');
    expect(git(dir, 'show', 'HEAD:a.txt').split('\n')[17]).toBe('line 18 changed');
    expect(git(dir, 'show', '--name-only', '--format=', 'HEAD').trim().split('\n')).toEqual([
      'a.txt',
      'new.txt',
    ]);
    expect(git(dir, 'diff', '--name-only').trim()).toBe('a.txt');
    expect(git(dir, 'diff', '-U0', 'a.txt')).toContain('+line 2 changed');
    expect(git(dir, 'diff', '--cached', '--name-only').trim()).toBe('staged.txt');

    await expect(
      repository.commitFiles({
        message: 'x',
        paths: [],
        untracked: [],
        amend: false,
        hunks: { 'a.txt': ['gone'] },
      }),
    ).rejects.toThrow(/has changed/);
  });

  it('commits a later hunk while skipping an earlier one that adds lines', async () => {
    const dir = path.join(work, 'hunks-shift');
    git(work, 'init', '-q', '-b', 'main', dir);
    git(dir, 'config', 'user.name', 'T');
    git(dir, 'config', 'user.email', 't@x');
    const lines = Array.from({ length: 12 }, (_, i) => `line ${i + 1}`);
    commitFile(dir, 'a.txt', lines.join('\n') + '\n', 'init');
    const changed = [...lines.slice(0, 2), 'new A', 'new B', ...lines.slice(2)];
    changed[9] = 'line 8 changed';
    changed.splice(12, 1);
    writeFileSync(path.join(dir, 'a.txt'), changed.join('\n') + '\n');
    const repository = (await Repository.open(dir))!;

    const patch = await repository.workingPatch('a.txt');
    expect(patch.hunks.map((h) => [h.oldStart, h.oldLines, h.newStart, h.newLines])).toEqual([
      [2, 0, 3, 2],
      [8, 1, 10, 1],
      [11, 1, 12, 0],
    ]);
    await repository.commitFiles({
      message: 'only line 8 and the removal',
      paths: [],
      untracked: [],
      amend: false,
      hunks: { 'a.txt': [patch.hunks[1].key, patch.hunks[2].key] },
    });
    const expected = [...lines];
    expected[7] = 'line 8 changed';
    expected.splice(10, 1);
    expect(git(dir, 'show', 'HEAD:a.txt')).toBe(expected.join('\n') + '\n');
    expect(readFileSync(path.join(dir, 'a.txt'), 'utf8')).toBe(changed.join('\n') + '\n');
  });

  it('rolls back chosen hunks of a file and keeps its other changes', async () => {
    const dir = path.join(work, 'hunks-rollback');
    git(work, 'init', '-q', '-b', 'main', dir);
    const lines = Array.from({ length: 10 }, (_, i) => `line ${i + 1}`);
    commitFile(dir, 'a.txt', lines.join('\n') + '\n', 'init');
    const changed = ['line 1', 'added', ...lines.slice(1)];
    changed[8] = 'line 8 changed';
    writeFileSync(path.join(dir, 'a.txt'), changed.join('\n') + '\n');
    const repository = (await Repository.open(dir))!;

    const patch = await repository.workingPatch('a.txt');
    await repository.rollbackHunks('a.txt', [patch.hunks[0].key]);
    const expected = [...lines];
    expected[7] = 'line 8 changed';
    expect(readFileSync(path.join(dir, 'a.txt'), 'utf8')).toBe(expected.join('\n') + '\n');
  });

  it('stages and unstages hunks and commits only what is staged', async () => {
    const dir = path.join(work, 'staging');
    git(work, 'init', '-q', '-b', 'main', dir);
    const lines = Array.from({ length: 20 }, (_, i) => `line ${i + 1}`);
    commitFile(dir, 'a.txt', lines.join('\n') + '\n', 'init');
    const changed = [...lines];
    changed[1] = 'line 2 changed';
    changed[17] = 'line 18 changed';
    writeFileSync(path.join(dir, 'a.txt'), changed.join('\n') + '\n');
    writeFileSync(path.join(dir, 'new.txt'), 'new\n');
    const repository = (await Repository.open(dir))!;

    const unstaged = await repository.unstagedPatch('a.txt');
    expect(unstaged.hunks).toHaveLength(2);
    await repository.stageHunks('a.txt', [unstaged.hunks[1].key], true);
    await repository.stage(['new.txt'], true);
    let state = await repository.stagingState();
    expect([...state.staged].sort()).toEqual(['a.txt', 'new.txt']);
    expect([...state.unstaged]).toEqual(['a.txt']);

    await repository.stage(['new.txt'], false);
    const staged = await repository.stagedPatch('a.txt');
    expect(staged.hunks).toHaveLength(1);
    await repository.rollbackHunks('a.txt', [(await repository.unstagedPatch('a.txt')).hunks[0].key], true);
    await repository.commitIndex('line 18', false);

    expect(git(dir, 'show', 'HEAD:a.txt').split('\n')[17]).toBe('line 18 changed');
    expect(git(dir, 'show', 'HEAD:a.txt').split('\n')[1]).toBe('line 2');
    state = await repository.stagingState();
    expect(state.staged.size + state.unstaged.size).toBe(0);
    expect(git(dir, 'status', '--porcelain')).toBe('?? new.txt\n');
  });

  it('cuts the log at a limit and says so', async () => {
    const dir = path.join(work, 'limit');
    git(work, 'init', '-q', '-b', 'main', dir);
    for (const n of [1, 2, 3]) commitFile(dir, 'a.txt', `${n}\n`, `c${n}`);
    const repository = (await Repository.open(dir))!;

    const cut = await repository.snapshot({ limit: 2 });
    expect(cut.commits.map((c) => c.subject)).toEqual(['c3', 'c2']);
    expect(cut.truncated).toBe(true);
    expect((await repository.snapshot({ limit: 3 })).truncated).toBe(false);
  });

  it('moves an old version of a branch onto a new base to compare it with the rebased one', async () => {
    const dir = path.join(work, 'interdiff');
    git(work, 'init', '-q', '-b', 'main', dir);
    commitFile(dir, 'a.txt', 'a\n', 'base');
    const oldBase = git(dir, 'rev-parse', 'HEAD').trim();
    git(dir, 'checkout', '-q', '-b', 'feature');
    commitFile(dir, 'f.txt', 'one\n', 'feature');
    const oldHead = git(dir, 'rev-parse', 'HEAD').trim();
    git(dir, 'checkout', '-q', 'main');
    commitFile(dir, 'm.txt', 'main\n', 'main moves on');
    const newBase = git(dir, 'rev-parse', 'HEAD').trim();
    git(dir, 'checkout', '-q', 'feature');
    git(dir, 'rebase', '-q', 'main');
    commitFile(dir, 'f.txt', 'one\ntwo\n', 'review fix');
    const newHead = git(dir, 'rev-parse', 'HEAD').trim();
    const repository = (await Repository.open(dir))!;

    const tree = await repository.rebasedTree(oldBase, oldHead, newBase);
    expect(tree).toBeDefined();
    const changes = await repository.changes(tree, newHead);
    expect(changes.map((c) => c.path)).toEqual(['f.txt']);
    expect((await repository.changes(oldHead, newHead)).map((c) => c.path).sort()).toEqual([
      'f.txt',
      'm.txt',
    ]);
  });

  it('stashes only the given files', async () => {
    const dir = path.join(work, 'partial-stash');
    git(work, 'init', '-q', '-b', 'main', dir);
    commitFile(dir, 'a.txt', 'a\n', 'init');
    commitFile(dir, 'b.txt', 'b\n', 'more');
    writeFileSync(path.join(dir, 'a.txt'), 'a changed\n');
    writeFileSync(path.join(dir, 'b.txt'), 'b changed\n');
    writeFileSync(path.join(dir, 'new.txt'), 'new\n');
    const repository = (await Repository.open(dir))!;

    await repository.stashSave('only a', true, ['a.txt', 'new.txt']);

    expect(git(dir, 'status', '--porcelain')).toBe(' M b.txt\n');
    expect(git(dir, 'stash', 'show', '--include-untracked', '--name-only').trim().split('\n').sort()).toEqual(
      ['a.txt', 'new.txt'],
    );
  });

  it('lists the commits that changed a folder', async () => {
    const dir = path.join(work, 'folder-history');
    git(work, 'init', '-q', '-b', 'main', dir);
    mkdirSync(path.join(dir, 'src'));
    commitFile(dir, 'src/a.txt', 'a\n', 'add src');
    commitFile(dir, 'b.txt', 'b\n', 'outside');
    commitFile(dir, 'src/a.txt', 'a2\n', 'change src');
    const repository = (await Repository.open(dir))!;

    const history = await repository.folderHistory('src');
    expect(history.commits.map((c) => c.subject)).toEqual(['change src', 'add src']);
  });

  it('filters the log by author, paths and changed text the way git does', async () => {
    const dir = path.join(work, 'query');
    git(work, 'init', '-q', '-b', 'main', dir);
    mkdirSync(path.join(dir, 'src'));
    commitFile(dir, 'README.md', 'readme\n', 'readme');
    commitFile(dir, 'src/a.ts', 'function parse() {}\n', 'add parse');
    commitFile(dir, 'README.md', 'readme 2\n', 'readme again');
    execFileSync('git', ['commit', '-q', '--allow-empty', '-m', 'by someone else'], {
      cwd: dir,
      env: {
        ...process.env,
        GIT_AUTHOR_NAME: 'Ann (QA)',
        GIT_AUTHOR_EMAIL: 'ann@x',
        GIT_COMMITTER_NAME: 'T',
        GIT_COMMITTER_EMAIL: 't@x',
      },
    });
    commitFile(dir, 'src/a.ts', 'function parseAll() {}\n', 'rename parse');
    const repository = (await Repository.open(dir))!;
    const subjects = async (query: LogQuery) =>
      (await repository.snapshot({ query })).commits.map((c) => c.subject);

    // Brackets are taken literally, not as a regular expression.
    expect(await subjects({ authors: ['ann (qa)'] })).toEqual(['by someone else']);
    // Where the text appeared and where it disappeared.
    expect(await subjects({ changes: 'function parse()' })).toEqual(['rename parse', 'add parse']);
    expect(await subjects({ changes: 'parse\\w+', changesRegex: true })).toEqual(['rename parse']);

    const byPath = (await repository.snapshot({ query: { paths: ['src'] } })).commits;
    expect(byPath.map((c) => c.subject)).toEqual(['rename parse', 'add parse']);
    // Parents are rewritten to the shown commits, so the graph stays connected.
    expect(byPath[0].parents).toEqual([byPath[1].hash]);
  });

  it('commits, stages, unstages and rolls back single lines of a hunk', async () => {
    const dir = path.join(work, 'lines');
    git(work, 'init', '-q', '-b', 'main', dir);
    commitFile(dir, 'f.txt', 'a\nb\nc\nd\n', 'base');
    const changed = 'a\nB\nC\nY\nd\n';
    writeFileSync(path.join(dir, 'f.txt'), changed);
    const repository = (await Repository.open(dir))!;
    const read = () => readFileSync(path.join(dir, 'f.txt'), 'utf8');
    const index = () => git(dir, 'show', ':f.txt');
    // Body of the only hunk: -b -c +B +C +Y.
    const key = (await repository.workingPatch('f.txt')).hunks[0].key;
    expect((await repository.workingPatch('f.txt')).hunks[0].text.slice(1)).toEqual([
      '-b',
      '-c',
      '+B',
      '+C',
      '+Y',
    ]);

    await repository.commitFiles({
      message: 'b to B',
      paths: [],
      untracked: [],
      amend: false,
      hunks: { 'f.txt': [`${key}@0,2`] },
    });
    expect(git(dir, 'show', 'HEAD:f.txt')).toBe('a\nB\nc\nd\n');
    expect(read()).toBe(changed);

    // Now the hunk against HEAD is: -c +C +Y.
    const rest = (await repository.unstagedPatch('f.txt')).hunks[0];
    expect(rest.text.slice(1)).toEqual(['-c', '+C', '+Y']);
    await repository.stageHunks('f.txt', [`${rest.key}@2`], true);
    expect(index()).toBe('a\nB\nc\nY\nd\n');

    await repository.stage(['f.txt'], true);
    const staged = (await repository.stagedPatch('f.txt')).hunks[0];
    expect(staged.text.slice(1)).toEqual(['-c', '+C', '+Y']);
    await repository.stageHunks('f.txt', [`${staged.key}@0,1`], false);
    expect(index()).toBe('a\nB\nc\nY\nd\n');

    const working = (await repository.workingPatch('f.txt')).hunks[0];
    await repository.rollbackHunks('f.txt', [`${working.key}@2`]);
    expect(read()).toBe('a\nB\nC\nd\n');
  });

  // Hundreds of git runs: slow on Windows runners.
  it('stages and rolls back any lines of a hunk at the end of a file without a line break', async () => {
    const cases = [
      ['a\nb\nc', 'a\nB\nC'],
      ['a\nb\nc', 'a\nB\nc\n'],
      ['a\nb\nc\n', 'a\nB\nC'],
      ['a\nb', 'a\nb\nc\nd'],
      ['a\nb\nc', 'a'],
    ];
    for (const [n, [before, after]] of cases.entries()) {
      const dir = path.join(work, `no-eol-${n}`);
      git(work, 'init', '-q', '-b', 'main', dir);
      commitFile(dir, 'f.txt', before, 'base');
      const repository = (await Repository.open(dir))!;
      const hunk = async () => (await repository.unstagedPatch('f.txt')).hunks[0];
      writeFileSync(path.join(dir, 'f.txt'), after);
      const changed = (await hunk()).text
        .slice(1)
        .flatMap((line, index) => (line[0] === '+' || line[0] === '-' ? [index] : []));
      // Every subset of the changed lines, staged first and then the rest, ends with the whole change staged;
      // rolled back first and then the rest, with the file as it was.
      for (let mask = 1; mask < 1 << changed.length; mask++) {
        const lines = changed.filter((_, i) => mask & (1 << i));
        const label = `${JSON.stringify(before)} → ${JSON.stringify(after)}, lines ${lines}`;
        git(dir, 'reset', '-q');
        writeFileSync(path.join(dir, 'f.txt'), after);
        await repository.stageHunks('f.txt', [`${(await hunk()).key}@${lines.join(',')}`], true);
        const rest = (await repository.unstagedPatch('f.txt')).hunks.map((h) => h.key);
        if (rest.length) await repository.stageHunks('f.txt', rest, true);
        expect(git(dir, 'show', ':f.txt'), label).toBe(after);

        git(dir, 'reset', '-q');
        await repository.rollbackHunks('f.txt', [`${(await hunk()).key}@${lines.join(',')}`], true);
        const left = (await repository.unstagedPatch('f.txt')).hunks.map((h) => h.key);
        if (left.length) await repository.rollbackHunks('f.txt', left, true);
        expect(readFileSync(path.join(dir, 'f.txt'), 'utf8'), label).toBe(before);
      }
    }
  }, 120_000);

  it('stages hunks and reads the log whatever diff and log settings the user has', async () => {
    const dir = path.join(work, 'user-config');
    git(work, 'init', '-q', '-b', 'main', dir);
    commitFile(dir, 'f.txt', 'a\nb\n', 'base');
    for (const [key, value] of [
      ['diff.noprefix', 'true'],
      ['color.diff', 'always'],
      ['log.showSignature', 'true'],
    ])
      git(dir, 'config', key, value);
    writeFileSync(path.join(dir, 'f.txt'), 'A\nb\nc\n');
    const repository = (await Repository.open(dir))!;

    const hunks = (await repository.unstagedPatch('f.txt')).hunks;
    expect(hunks).toHaveLength(2);
    await repository.stageHunks('f.txt', [hunks[1].key], true);
    expect(git(dir, 'show', ':f.txt')).toBe('a\nb\nc\n');
    expect(await repository.hunks('HEAD', WORKTREE, { path: 'f.txt', status: 'M' })).toHaveLength(2);
    expect((await repository.snapshot()).commits.map((c) => c.subject)).toEqual(['base']);
  });

  it('reads a file of a revision through its filters, as Git LFS needs', async () => {
    const dir = path.join(work, 'filters');
    git(work, 'init', '-q', '-b', 'main', dir);
    git(dir, 'config', 'filter.upper.smudge', 'tr a-z A-Z');
    git(dir, 'config', 'filter.upper.clean', 'tr A-Z a-z');
    writeFileSync(path.join(dir, '.gitattributes'), '*.up filter=upper\n');
    commitFile(dir, 'f.up', 'abc\n', 'base');
    const repository = (await Repository.open(dir))!;

    expect(git(dir, 'cat-file', 'blob', 'HEAD:f.up')).toBe('abc\n');
    expect((await repository.showFile('HEAD', 'f.up')).toString()).toBe('ABC\n');
  });

  it('leaves git notes and refs prefetched by git maintenance out of the log', async () => {
    const dir = path.join(work, 'notes');
    git(work, 'init', '-q', '-b', 'main', dir);
    commitFile(dir, 'a.txt', 'a\n', 'a');
    commitFile(dir, 'a.txt', 'b\n', 'b');
    git(dir, 'notes', 'add', '-m', 'note', 'HEAD');
    git(dir, 'checkout', '-q', '--detach', 'HEAD~1');
    commitFile(dir, 'c.txt', 'c\n', 'prefetched');
    git(dir, 'update-ref', 'refs/prefetch/remotes/origin/main', 'HEAD');
    git(dir, 'checkout', '-q', 'main');
    const repository = (await Repository.open(dir))!;

    expect((await repository.snapshot()).commits.map((c) => c.subject)).toEqual(['b', 'a']);
  });

  it('reads the details of the commits of a range in one run, as one by one', async () => {
    const dir = path.join(work, 'range-details');
    git(work, 'init', '-q', '-b', 'main', dir);
    commitFile(dir, 'a.txt', 'a\n', 'base');
    commitFile(dir, 'a.txt', 'b\n', 'second\n\nbody with\nlines');
    commitFile(dir, 'a.txt', 'c\n', 'third');
    const repository = (await Repository.open(dir))!;

    const commits = await repository.commitsDetails('HEAD~2..HEAD', 10);
    expect(commits.map((c) => c.message)).toEqual(['third', 'second\n\nbody with\nlines']);
    expect(commits[1]).toEqual(await repository.commitDetails('HEAD~1'));
    expect(await repository.commitsDetails('HEAD~2..HEAD', 1)).toHaveLength(1);
  });

  it('stages single lines of a deletion and of an addition at the top of a file', async () => {
    const dir = path.join(work, 'line-edges');
    git(work, 'init', '-q', '-b', 'main', dir);
    commitFile(dir, 'f.txt', '1\n2\n3\n4\n5\n', 'base');
    writeFileSync(path.join(dir, 'f.txt'), 'X\nY\n1\n5\n');
    const repository = (await Repository.open(dir))!;
    const [top, deletion] = (await repository.unstagedPatch('f.txt')).hunks;
    expect(top.text.slice(1)).toEqual(['+X', '+Y']);
    expect(deletion.text.slice(1)).toEqual(['-2', '-3', '-4']);

    await repository.stageHunks('f.txt', [`${top.key}@1`, `${deletion.key}@1`], true);
    expect(git(dir, 'show', ':f.txt')).toBe('Y\n1\n2\n4\n5\n');
  });
});

describe('parseShortStat', () => {
  it('reads the counts and takes a left out part for 0', () => {
    expect(parseShortStat(' 3 files changed, 10 insertions(+), 2 deletions(-)\n')).toEqual({
      files: 3,
      added: 10,
      removed: 2,
    });
    expect(parseShortStat(' 1 file changed, 1 deletion(-)\n')).toEqual({ files: 1, added: 0, removed: 1 });
    expect(parseShortStat('')).toEqual({ files: 0, added: 0, removed: 0 });
  });
});

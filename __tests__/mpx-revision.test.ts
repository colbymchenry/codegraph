import { execFileSync } from 'node:child_process';
import { mkdtempSync, renameSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { CodeGraph } from '../src';
import { MAX_SOURCE_FILE_SIZE_BYTES } from '../src/file-limits';
import { queryRevision } from '../src/mpx/revision';

it('reads isolated commit graphs, compares renamed and deleted uses and leaves the published index intact', async () => {
  const root = mkdtempSync(join(tmpdir(), 'cg-mpx-history-'));
  const git = (...args: string[]) => execFileSync('git', ['-c', 'user.name=fixture', '-c',
    'user.email=fixture@example.invalid', '-c', 'commit.gpgSign=false', '-c', 'core.hooksPath=/dev/null', ...args],
  { encoding: 'utf8', cwd: root }).trim();
  const save = () => {
    git('add', '-A');
    git('commit', '-qm', 'fixture');
    return git('rev-parse', 'HEAD');
  };
  const page = (card: string, method: string) => writeFileSync(join(root, 'home.mpx'),
    `<template><card/></template><json>{usingComponents:{card:'./${card}'}}</json><script>Page({${method}(){}})</script>`);
  const candidates = (value: ReturnType<CodeGraph['mpx']>) => 'candidates' in value ? value.candidates : [];
  let cg: CodeGraph | undefined;
  try {
    git('init', '-q');
    page('card', 'submitMpx');
    writeFileSync(join(root, 'card.mpx'), '<template><view/></template>');
    if (process.platform !== 'win32') symlinkSync('home.mpx', join(root, 'link.mpx'));
    const initial = save();
    renameSync(join(root, 'card.mpx'), join(root, 'tile.mpx'));
    page('tile', 'submitMpx');
    const moved = save();
    unlinkSync(join(root, 'tile.mpx'));
    const deleted = save();
    page('tile', 'changedMpx');
    cg = await CodeGraph.init(root);
    await cg.indexAll();
    await expect(cg.mpxRevision({ revision: '' })).rejects.toThrow('Invalid Mpx revision');
    await expect(cg.mpxRevision({ revision: 'absent-branch' })).rejects.toThrow('Unknown Mpx revision');
    const published = cg.mpx({ symbol: 'changedMpx' });
    expect(candidates(published)).toHaveLength(1);
    expect(candidates(cg.mpx({ symbol: 'submitMpx' }))).toEqual([]);
    const history = await queryRevision(cg, { revision: moved, compare: initial, symbol: 'submitMpx' });
    expect(candidates(history)).toMatchObject([{ path: 'home.mpx' }]);
    expect(history).toMatchObject({ revision: moved, impact: {
      comparable: true, renames: { 'card.mpx': 'tile.mpx' },
      retained: expect.arrayContaining([expect.objectContaining({
        before: expect.objectContaining({ edge: expect.objectContaining({ kind: 'uses', dst: 'card.mpx#$component' }) }),
        after: expect.objectContaining({ edge: expect.objectContaining({ kind: 'uses', dst: 'tile.mpx#$component' }) }),
      })]),
    } });
    const historicalKey = candidates(history)![0]!.traceKey;
    expect(candidates(await queryRevision(cg, { revision: moved, symbol: historicalKey }))).toEqual(candidates(history));
    expect(() => cg!.mpx({ symbol: historicalKey })).toThrow(/Stale/);
    const other = mkdtempSync(join(tmpdir(), 'cg-mpx-other-'));
    try {
      git('clone', '--quiet', '--local', '--no-checkout', root, other);
      const clone = await CodeGraph.init(other);
      try {
        await expect(queryRevision(clone, { revision: moved, symbol: historicalKey })).rejects.toThrow(/Stale/);
      } finally {
        clone.close();
      }
    } finally {
      rmSync(other, { recursive: true, force: true });
    }
    const change = await queryRevision(cg, { compare: moved, revision: deleted });
    expect(change).toMatchObject({ impact: { comparable: true, added: [], removed: expect.arrayContaining([
      expect.objectContaining({ edge: expect.objectContaining({ kind: 'uses', src: 'home.mpx#$component', dst: 'tile.mpx#$component' }) }),
    ]) } });
    expect(await queryRevision(cg, { compare: 'missing' })).toMatchObject({ impact: {
      comparable: false, reason: 'revision_unavailable',
    } });
    expect(cg.mpx({ symbol: 'changedMpx' })).toEqual(published);
    page('tile', 'submitMpx');
    await cg.sync();
    expect(() => cg!.mpx({ symbol: candidates(published)![0]!.traceKey })).toThrow(/Stale/);
    expect(await queryRevision(cg, { compare: deleted, symbol: 'submitMpx' })).toMatchObject({
      revision: 'worktree', candidates: [{ path: 'home.mpx' }],
      impact: { comparable: true, added: [], removed: [], retained: [] },
    });
    const config = join(root, '.codegraph-mpx.json');
    writeFileSync(config, '[{"mode":"ios","env":"test"}]');
    await cg.sync();
    expect(await queryRevision(cg, { compare: deleted })).toMatchObject({ impact: {
      comparable: false, reason: 'incompatible_build',
    } });

    writeFileSync(join(root, 'home.mpx'), '<template><image src="./large.png?useLocal=true"/></template>');
    writeFileSync(config, '[{"mode":"wx","env":"test"}]');
    writeFileSync(join(root, 'large.png'), Buffer.alloc(MAX_SOURCE_FILE_SIZE_BYTES + 1));
    const withImage = save();
    await cg.sync();
    expect(cg.getMpxRelations().some(r => r.edge.kind === 'asset')).toBe(true);
    expect(await queryRevision(cg, { compare: withImage })).toMatchObject({
      impact: { comparable: true, added: [], removed: [] },
    });

    // A template-only edit moves a retained binding. Define key order
    // must not make the two builds incompatible.
    const template = '<button bindtap="submitMpx"/>';
    writeFileSync(join(root, 'home.mpx'), '<template src="./home.wxml"/><script>Page({submitMpx(){}})</script>');
    writeFileSync(join(root, 'home.wxml'), template);
    writeFileSync(config, '[{"mode":"wx","env":"test","defines":{"CHANNEL":"alpha","EXTRA":true}}]');
    const base = save();
    writeFileSync(config, '[{"mode":"wx","env":"test","defines":{"EXTRA":true,"CHANNEL":"alpha"}}]');
    writeFileSync(join(root, 'home.wxml'), '\n' + template);
    await cg.sync();
    const comparison = await queryRevision(cg, { compare: base });
    expect(comparison).toMatchObject({ impact: { comparable: true, retained: expect.arrayContaining([
      expect.objectContaining({
        before: expect.objectContaining({ edge: expect.objectContaining({ kind: 'binds', path: 'home.wxml', line: 1 }) }),
        after: expect.objectContaining({ edge: expect.objectContaining({ kind: 'binds', path: 'home.wxml', line: 2 }) }),
      }),
    ]) } });
    writeFileSync(config, '[{"mode":"wx","env":"test","defines":{"CHANNEL":"beta","EXTRA":true}}]');
    await cg.sync();
    const incompatible = await queryRevision(cg, { compare: base });
    expect(incompatible).toMatchObject({ impact: { comparable: false, reason: 'incompatible_build' } });
    expect(JSON.stringify(incompatible)).not.toMatch(/alpha|beta|definesDigest/);
  } finally {
    cg?.close();
    rmSync(root, { recursive: true, force: true });
  }
}, 60000);

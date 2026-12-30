// The handler end to end on GitHub event fixtures, against a stub Linear (canon § B, with the I/O in).
// Run: node --test handler.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { handle as handleWith, handleTag, prOf, tagPrsWith, joinPrsWith, linearClient, PAUSES } from './handler.mjs';
const handle = (ev, L, opts) => handleWith(ev, { linear: L, files: async () => ['tools/x.mjs'] }, opts);

const STATES = ['Backlog', 'Ready', 'Queued', 'Building', 'In Review', 'On the Train', 'Awaiting Settlement', 'Hotfixed', 'Shipped', 'Done', 'Gated', 'Needs a Sitting', "Darko's Call"];

function stubLinear(issues) {
  const calls = [];
  return {
    calls,
    issue: async (key) => (issues[key] ? { id: `id-${key}`, key, teamId: 't', delegateId: null, handlerNotes: [], ...issues[key] } : null),
    stateId: async (_t, name) => (STATES.includes(name) ? `s-${name}` : null),
    setState: async (id, s) => { calls.push(['state', id, s]); },
    comment: async (id, body) => { calls.push(['comment', id, body]); },
    setDelegate: async (id, u) => { calls.push(['delegate', id, u]); },
  };
}

const event = (action, o = {}) => ({
  action,
  repository: { full_name: o.repo ?? 'postmark-town/postmark-office' },
  pull_request: {
    number: 51, draft: o.draft ?? false, merged: o.merged ?? false, body: o.body ?? 'closes WLD-51',
    base: { ref: o.base ?? 'train/2026-w43' }, head: { ref: o.head ?? 'wld-51-fix', sha: o.headSha, repo: { full_name: o.headRepo ?? o.repo ?? 'postmark-town/postmark-office' } },
    merge_commit_sha: o.mergeSha,
    state: o.state, user: { login: o.author ?? 'bevel-starforge[bot]' },
    merged_by: o.merged ? { login: o.mergedBy ?? 'wright-starforge' } : null,
  },
});

test('event → pr: a fork is never ours, whoever wrote it', () => {
  assert.equal(prOf(event('opened', { headRepo: 'someone/postmark-office', author: 'wright-starforge' })).author, null);
  assert.equal(prOf(event('opened')).author, 'bevel-starforge[bot]');
});
test('draft opened on a Queued issue → Building, one state write', async () => {
  const L = stubLinear({ 'WLD-51': { state: 'Queued' } });
  const r = await handle(event('opened', { draft: true, body: '' }), L);
  assert.deepEqual(L.calls, [['state', 'id-WLD-51', 's-Building']]);
  assert.deepEqual(r.did, ['WLD-51: Queued → Building']);
});
test("red zone: Darko's Call is never left; one note, and a redelivered event adds none", async () => {
  const L = stubLinear({ 'WLD-51': { state: "Darko's Call" } });
  const r = await handle(event('closed', { merged: true }), L);
  assert.equal(L.calls.length, 1); assert.equal(L.calls[0][0], 'comment');
  const again = stubLinear({ 'WLD-51': { state: "Darko's Call", handlerNotes: [r.note] } });
  await handle(event('closed', { merged: true }), again);
  assert.deepEqual(again.calls, []);
});
test('a waiting state: the note says who holds the issue, once, though the holder changes; Gated and an issue nobody holds say none (CORE-289)', async () => {
  const at = (o) => stubLinear({ 'WLD-51': o }), merged = event('closed', { merged: true, body: 'unsure · WLD-51' });
  for (const state of ['Needs a Decision', 'Needs Doing', 'Needs Checking']) {
    const L = at({ state, holder: 'Bevel' }); await handle(merged, L);
    assert.deepEqual(L.calls.map((c) => c[0]), ['comment'], `${state}: a note, no move and nobody new asked`);
    assert.match(L.calls[0][2], new RegExp(`^postmark-office#51 merged, unsure whether it finishes WLD-51; it stays in ${state} \\(.*\\)\\. Bevel holds it\\.$`));
    for (const holder of ['Bevel', 'Wright', null]) { const again = at({ state, holder, handlerNotes: [L.calls[0][2]] }); await handle(merged, again); assert.deepEqual(again.calls, [], `${state}, now ${holder}'s`); }
    const nobody = at({ state, holder: null }); await handle(merged, nobody); assert.doesNotMatch(nobody.calls[0][2], /holds it|null/);
  }
  const gated = at({ state: 'Gated', holder: 'Bevel' }); await handle(merged, gated); assert.doesNotMatch(gated.calls[0][2], /holds it/);
  const building = at({ state: 'In Review', holder: 'Bevel' }); await handle(merged, building); assert.doesNotMatch(building.calls[0][2], /holds it/);
  assert.match(readFileSync(new URL('./handler.mjs', import.meta.url), 'utf8'), /delegate\{ id name \}[\s\S]*holder: i\.delegate\?\.name \?\? null,/, 'the client asks for the name and hands it on (reads the source)');
});
test('merged into train, closes → On the Train', async () => {
  const L = stubLinear({ 'WLD-51': { state: 'In Review' } });
  await handle(event('closed', { merged: true }), L);
  assert.deepEqual(L.calls, [['state', 'id-WLD-51', 's-On the Train']]);
});
test('unsure at merge: no state write, one note, and the delegate to the lane’s lead (Bevel’s Linear app user)', async () => {
  const L = stubLinear({ 'WLD-51': { state: 'In Review' } });
  const r = await handle(event('closed', { merged: true, body: 'unsure · WLD-51' }), L);
  assert.deepEqual(L.calls, [['comment', 'id-WLD-51', r.note], ['delegate', 'id-WLD-51', '71ffbdfa-48c0-47c4-90d1-e13c77eceb69']]);
});
test('unsure at merge, already delegated to that lead: the note only', async () => {
  const L = stubLinear({ 'WLD-51': { state: 'In Review', delegateId: '71ffbdfa-48c0-47c4-90d1-e13c77eceb69' } });
  const r = await handle(event('closed', { merged: true, body: 'unsure · WLD-51' }), L);
  assert.deepEqual(L.calls.map((c) => c[0]), ['comment']);
  assert.match(r.did.at(-1), /already delegated to bevel/);
});
test('an in-session lane’s unsure goes to Wright’s Linear user', async () => {
  const L = stubLinear({ 'WLD-51': { state: 'In Review' } });
  await handle(event('closed', { merged: true, body: 'unsure · WLD-51', author: 'wright-starforge' }), L);
  assert.deepEqual(L.calls.at(-1), ['delegate', 'id-WLD-51', 'fadf18ad-dd89-407a-a73a-3864bae90545']);
});
test('a stranger citing our issue: Linear is not even read', async () => {
  let reads = 0;
  const L = { ...stubLinear({ 'WLD-51': { state: 'In Review' } }), issue: async () => { reads += 1; return null; } };
  await handle(event('closed', { merged: true, author: 'foundoutanyway' }), L);
  assert.equal(reads, 0);
});
test('dry run: says what it would do, writes nothing', async () => {
  const L = stubLinear({ 'WLD-51': { state: 'Building' } });
  const r = await handle(event('ready_for_review'), L, { dry: true });
  assert.deepEqual(L.calls, []); assert.deepEqual(r.did, ['WLD-51: Building → In Review']);
});
// Darko 2026-10-21 11:34: a ready PR moves its issue only when its done line finishes it (closes, or the last part);
// with no line the handler never guesses "done", so the issue the branch names holds where it is
test('a ready PR with no done line: the check fails, and the issue the branch names holds its state', async () => {
  const L = stubLinear({ 'WLD-51': { state: 'Building' } });
  const r = await handle(event('ready_for_review', { body: 'no line' }), L);
  assert.equal(r.check.ok, false);
  assert.deepEqual(L.calls.filter((c) => c[0] === 'state'), []);
});
test('a ready PR that closes its issue moves it to In Review', async () => {
  const L = stubLinear({ 'WLD-51': { state: 'Building' } });
  await handle(event('ready_for_review', { body: 'closes WLD-51' }), L);
  assert.deepEqual(L.calls, [['state', 'id-WLD-51', 's-In Review']]);
});

test('#3: a stranger\'s event never makes a Linear client (no mint)', async () => {
  let made = 0;
  await handleWith(event('closed', { merged: true, author: 'foundoutanyway' }), { linear: async () => { made += 1; return null; } });
  assert.equal(made, 0);
});
test('#3: our author with no issue key: no client either', async () => {
  let made = 0;
  await handleWith(event('opened', { body: 'misc', head: 'chore-x' }), { linear: async () => { made += 1; return null; } });
  assert.equal(made, 0);
});
test('#5: a deleted fork (no head repo) is never ours', () => {
  const ev = event('opened');
  ev.pull_request.head.repo = null;
  assert.equal(prOf(ev).author, null);
});
test('#6: a site PR into main reads its files and ships when they are all live-on-merge paths', async () => {
  const L = stubLinear({ 'WLD-51': { state: 'In Review' } });
  let asked = null;
  await handleWith(event('closed', { merged: true, repo: 'postmark-town/postmark-site', base: 'main' }), { linear: L, files: async (repo, n) => { asked = `${repo}#${n}`; return ['public/renditions/a.png']; } });
  assert.equal(asked, 'postmark-town/postmark-site#51');
  assert.deepEqual(L.calls, [['state', 'id-WLD-51', 's-Shipped']]);
});
test('#6: a files read that fails is a note, never a guess', async () => {
  const L = stubLinear({ 'WLD-51': { state: 'In Review' } });
  const r = await handleWith(event('closed', { merged: true, repo: 'postmark-town/postmark-site', base: 'main' }), { linear: L, files: async () => { throw new Error('403'); } });
  assert.equal(r.move, null); assert.match(r.note, /could not be read/);
});
// ── STAR-203: a takes-main PR never reads Linear ──
test('STAR-203: a takes-main PR (branch or title) passes with no Linear client made', async () => {
  for (const o of [{ head: 'take-main/2026-w47', body: '' }, { head: 'take-main/2026-w47', body: 'closes WLD-51' }, { head: 'x', body: 'closes WLD-51', title: 'train/2026-w47 takes main at 9be687d1f' }]) {
    let made = 0;
    const ev = event('opened', o); ev.pull_request.title = o.title ?? 'x';
    const r = await handleWith(ev, { linear: async () => { made += 1; return null; } });
    assert.equal(made, 0); assert.equal(r.check.ok, true); assert.match(r.check.summary, /takes main/);
  }
});

// ── STAR-203: the town's merge into main is live on merge; the handler reads the PR's files ──
test('STAR-203: a docs-only town PR into main reads its files and is Shipped; a tools/ one is Hotfixed; the train\'s own is never read', async () => {
  const town = { repo: 'postmark-town/postmark', base: 'main', merged: true, head: 'wld-51-hearth' };
  const docs = stubLinear({ 'WLD-51': { state: 'In Review' } });
  let asked = null;
  await handleWith(event('closed', town), { linear: docs, files: async (repo, n) => { asked = `${repo}#${n}`; return ['HEARTH-SETUP.md']; } });
  assert.equal(asked, 'postmark-town/postmark#51');
  assert.deepEqual(docs.calls.map((c) => c.slice(0, 3)).filter((c) => c[0] === 'state'), [['state', 'id-WLD-51', 's-Shipped']]);
  const code = stubLinear({ 'WLD-51': { state: 'In Review' } });
  await handleWith(event('closed', town), { linear: code, files: async () => ['tools/mint.mjs'] });
  assert.deepEqual(code.calls.filter((c) => c[0] === 'state'), [['state', 'id-WLD-51', 's-Hotfixed']]);
  let reads = 0;
  await handleWith(event('closed', { ...town, head: 'train/2026-w47' }), { linear: stubLinear({ 'WLD-51': { state: 'In Review' } }), files: async () => { reads += 1; return []; } });
  assert.equal(reads, 0);
  const none = stubLinear({ 'WLD-51': { state: 'In Review' } });
  await handleWith(event('closed', town), { linear: none, files: async () => { throw new Error('403'); } });
  assert.deepEqual(none.calls.filter((c) => c[0] === 'state'), []);
});

// ── STAR-203: Hotfixed at the tag, on a fixture commit range through a fake GitHub ──
const REPO = 'postmark-town/postmark-office';
const apiPr = (n, o = {}) => ({ number: n, draft: false, merged: o.merged ?? true, title: o.title ?? `PR ${n}`, body: o.body ?? 'closes WLD-51',
  base: { ref: o.base ?? 'main' }, head: { ref: o.head ?? 'hotfix/x', repo: { full_name: REPO } }, user: { login: o.author ?? 'jetto-starforge[bot]' }, merged_by: { login: 'wright-starforge' } });
function fakeApi(over = {}) {
  const served = [];
  const routes = {
    [`/repos/${REPO}/git/matching-refs/tags/release/`]: ['release/2026-w47.16', 'release/2026-w47.17', 'release/2026-w47.18', 'release/2026-w47.9'].map((t) => ({ ref: `refs/tags/${t}` })),
    [`/repos/${REPO}/compare/release%2F2026-w47.17...release%2F2026-w47.18`]: { ahead_by: 4, commits: ['Fix the doorstep (#1122)', 'Merge pull request #1124 from postmark-town/pos-1081', 'Bump (#1125)', 'chore: no pr'].map((message) => ({ commit: { message } })) },
    [`/repos/${REPO}/pulls/1122`]: apiPr(1122),
    [`/repos/${REPO}/pulls/1124`]: apiPr(1124, { base: 'train/2026-w47', body: 'closes WLD-51', head: 'wld-51-copy' }),
    [`/repos/${REPO}/pulls/1125`]: apiPr(1125, { head: 'take-main/2026-w47', body: '', title: 'train/2026-w47 takes main at abc' }),
    ...over,
  };
  const api = async (path) => { served.push(path); if (!(path in routes)) throw new Error(`unexpected GitHub read ${path}`); return routes[path]; };
  api.served = served;
  return api;
}
const tagEvent = (tag = 'release/2026-w47.18', repo = REPO) => ({ ref: `refs/tags/${tag}`, repository: { full_name: repo } });

test('STAR-203 tag mode: the range between the previous release tag and this one yields the PRs its commits name', async () => {
  const api = fakeApi();
  const { prs, prev } = await tagPrsWith(api, REPO, 'release/2026-w47.18');
  assert.equal(prev, 'release/2026-w47.17');
  assert.deepEqual(prs.map((p) => [p.number, p.base]), [[1122, 'main'], [1124, 'train/2026-w47'], [1125, 'main']]);
  assert.ok(!api.served.some((p) => p.includes('1126')));
});
test('STAR-203 tag mode: a live tag sets the hotfix PR\'s issue to Hotfixed with a note naming the tag; the train copy and takes-main PRs add nothing', async () => {
  const L = stubLinear({ 'WLD-51': { state: 'In Review' } });
  const r = await handleTag(tagEvent(), { linear: L, tagPrs: (repo, tag) => tagPrsWith(fakeApi(), repo, tag) });
  assert.deepEqual(L.calls.map((c) => c.slice(0, 3)).map((c) => (c[0] === 'comment' ? ['comment', c[1]] : c)), [['state', 'id-WLD-51', 's-Hotfixed'], ['comment', 'id-WLD-51']]);
  assert.match(L.calls[1][2], /release\/2026-w47\.18 is live and contains postmark-office#1122/);
  assert.equal(r.did.length, 2);
});
test('STAR-203 tag mode: a re-run is quiet (already Hotfixed: nothing; the note is never posted twice)', async () => {
  const done = stubLinear({ 'WLD-51': { state: 'Hotfixed' } });
  await handleTag(tagEvent(), { linear: done, tagPrs: (repo, tag) => tagPrsWith(fakeApi(), repo, tag) });
  assert.deepEqual(done.calls, []);
  const first = stubLinear({ 'WLD-51': { state: 'In Review' } });
  const r = await handleTag(tagEvent(), { linear: first, tagPrs: (repo, tag) => tagPrsWith(fakeApi(), repo, tag) }, { dry: true });
  assert.deepEqual(first.calls, []); assert.match(r.did[0], /In Review → Hotfixed/);
});
test('STAR-203 tag mode: a Linear team without a Hotfixed state fails the step (after the other issues are done), and writes nothing', async () => {
  const L = { ...stubLinear({ 'WLD-51': { state: 'In Review' } }), stateId: async () => null };
  await assert.rejects(() => handleTag(tagEvent(), { linear: L, tagPrs: (repo, tag) => tagPrsWith(fakeApi(), repo, tag) }), /has no state "Hotfixed"/);
  assert.deepEqual(L.calls, []);
});
test('STAR-203 tag mode: no previous tag, or a ship-sized range, is a note and no Linear client', async () => {
  let made = 0;
  const linear = async () => { made += 1; return null; };
  const none = await handleTag(tagEvent('release/2026-w40'), { linear, tagPrs: (repo, tag) => tagPrsWith(fakeApi(), repo, tag) });
  assert.match(none.check.summary, /no previous release tag/);
  const big = fakeApi({ [`/repos/${REPO}/compare/release%2F2026-w47.17...release%2F2026-w47.18`]: { ahead_by: 400, commits: Array.from({ length: 250 }, () => ({ commit: { message: 'x (#1)' } })) } });
  const r = await handleTag(tagEvent(), { linear, tagPrs: (repo, tag) => tagPrsWith(big, repo, tag) });
  assert.match(r.check.summary, /too many to read as a hotfix/);
  assert.equal(made, 0);
});
// Truey on 2262779: matching-refs returns every match in one answer and ignores page and per_page (168 refs on every page
// in the live office), so a loop re-read them 30 times. It is read once, and the previous tag is found in that one answer.
test('STAR-203 tag mode: the release tag listing is read once, however many tags there are', async () => {
  const many = Array.from({ length: 168 }, (_, i) => ({ ref: `refs/tags/release/2026-w${String(10 + Math.floor(i / 10)).padStart(2, '0')}.${i % 10 + 1}` }));
  many.push({ ref: 'refs/tags/release/2026-w47.17' }, { ref: 'refs/tags/release/2026-w47.18' });
  const api = fakeApi({ [`/repos/${REPO}/git/matching-refs/tags/release/`]: many });
  const { prev } = await tagPrsWith(api, REPO, 'release/2026-w47.18');
  assert.equal(prev, 'release/2026-w47.17');
  assert.equal(api.served.filter((p) => p.includes('matching-refs')).length, 1);
  assert.ok(api.served.every((p) => !p.includes('page=')), 'no paged read');
});
// Truey finding 6: a "(#N)" in a subject that isn't a PR here is a 404 from pulls/N; it is skipped with a line, never a failure
test('STAR-203 tag mode: a (#N) that is not a PR (404) is skipped with a summary line, and the rest are read', async () => {
  const notFound = () => Object.assign(new Error('HTTP 404'), { status: 404 });
  const base = fakeApi();
  const api = async (path) => { if (path.endsWith('/pulls/1124')) throw notFound(); return base(path); };
  const r = await tagPrsWith(api, REPO, 'release/2026-w47.18');
  assert.deepEqual(r.prs.map((p) => p.number), [1122, 1125]);
  assert.match(r.skipped[0], /#1124 .* not a PR of postmark-town\/postmark-office \(404\); skipped/);
  const L = stubLinear({ 'WLD-51': { state: 'In Review' } }), lines = [];
  const out = await handleTag(tagEvent(), { linear: L, tagPrs: (repo, tag) => tagPrsWith(api, repo, tag) }, { log: (s) => lines.push(s) });
  assert.ok(lines.some((l) => /#1124 .*\(404\)/.test(l)));
  assert.match(out.check.summary, /1 skipped/);
  assert.deepEqual(L.calls.map((c) => c[0]), ['state', 'comment']);
});
test('STAR-203 tag mode: any other GitHub failure still fails the run (nothing moves on a half-read range)', async () => {
  const base = fakeApi();
  const api = async (path) => { if (path.endsWith('/pulls/1122')) throw Object.assign(new Error('HTTP 502'), { status: 502 }); return base(path); };
  await assert.rejects(() => tagPrsWith(api, REPO, 'release/2026-w47.18'), /502/);
});
test('STAR-203 tag mode: an unsure hotfix at the tag gets a note and no state write', async () => {
  const L = stubLinear({ 'POS-5': { state: 'In Review' } });
  const api = fakeApi({ [`/repos/${REPO}/pulls/1122`]: apiPr(1122, { body: 'unsure · POS-5', head: 'pos-5-x' }) });
  await handleTag(tagEvent(), { linear: L, tagPrs: (repo, tag) => tagPrsWith(api, repo, tag) });
  assert.deepEqual(L.calls.map((c) => c[0]), ['comment']);
  assert.match(L.calls[0][2], /an unsure hotfix for POS-5/);
});
test('STAR-203 tag mode: a repo with no release tags (the town, world) or a non-release ref never reads GitHub or Linear', async () => {
  const boom = () => { throw new Error('must not be called'); };
  for (const repo of ['postmark-town/postmark-world', 'postmark-town/postmark']) {
    const w = await handleTag(tagEvent('release/2026-w47.18', repo), { linear: boom, tagPrs: boom });
    assert.match(w.check.summary, /no release tags/, repo);
  }
  const v = await handleTag({ ref: 'refs/tags/v1', repository: { full_name: REPO } }, { linear: boom, tagPrs: boom });
  assert.match(v.check.summary, /not a release tag/);
});

// ── CORE-416: an issue whose number changed ──
// UI's issues move into POS, and an open PR still says "closes UI-55". Linear answers UI-55 with the issue as it is now,
// POS-2050, and lists its old numbers. Until this, the handler read that as "not found" and moved nothing.
const moved = (o) => stubLinear({ 'UI-55': { key: 'POS-2050', previousKeys: ['CORE-9', 'UI-55'], ...o } });
const ui = (action, o = {}) => event(action, { head: 'ui-55-doorstep', body: 'closes UI-55', ...o });
/** One note, naming the new number and saying the old one once. */
const oneNote = (L) => { const c = L.calls.filter((x) => x[0] === 'comment'); assert.equal(c.length, 1); assert.match(c[0][2], /POS-2050/); assert.equal(c[0][2].split('UI-55').length - 1, 1, c[0][2]); assert.match(c[0][2], /\(The PR says UI-55, POS-2050's old number\.\)$/); return c[0][2]; };

test('CORE-416: a draft, a ready PR and a FIX naming the old number move the issue, with no note', async () => {
  for (const [ev, state, to] of [[ui('opened', { draft: true }), 'Queued', 'Building'], [ui('ready_for_review'), 'Building', 'In Review'], [ui('converted_to_draft', { draft: true }), 'In Review', 'Building']]) {
    const L = moved({ state }), r = await handle(ev, L);
    assert.deepEqual(L.calls, [['state', 'id-UI-55', `s-${to}`]]);
    assert.deepEqual(r.did, [`POS-2050: ${state} → ${to}`]);
  }
});
test('CORE-416: merged with closes, the issue goes On the Train; the branch alone may name it too', async () => {
  const L = moved({ state: 'In Review' });
  await handle(ui('closed', { merged: true }), L);
  assert.deepEqual(L.calls, [['state', 'id-UI-55', 's-On the Train']]);
  const byBranch = moved({ state: 'Queued' });
  await handle(ui('opened', { draft: true, body: '' }), byBranch);
  assert.deepEqual(byBranch.calls, [['state', 'id-UI-55', 's-Building']]);
});
test('CORE-416: merged with unsure, the question goes up with one note, which says both numbers', async () => {
  const L = moved({ state: 'In Review' });
  await handle(ui('closed', { merged: true, body: 'unsure · UI-55' }), L);
  assert.deepEqual(L.calls.map((c) => c[0]), ['comment', 'delegate']);
  assert.match(oneNote(L), /does it finish POS-2050\?/);
});
test('CORE-416: an issue already Done stays Done, with one note, and a redelivered event adds none', async () => {
  const L = moved({ state: 'Done' });
  await handle(ui('closed', { merged: true }), L);
  assert.deepEqual(L.calls.map((c) => c[0]), ['comment']);
  const note = oneNote(L); assert.match(note, /POS-2050 is already Done/);
  const again = moved({ state: 'Done', handlerNotes: [note] });
  await handle(ui('closed', { merged: true }), again);
  assert.deepEqual(again.calls, []);
});
test('CORE-416: a red-zone issue holds, and a hotfix note from before the move still holds its train copy', async () => {
  const L = moved({ state: 'Gated' });
  await handle(ui('ready_for_review'), L);
  assert.deepEqual(L.calls.map((c) => c[0]), ['comment']); assert.match(oneNote(L), /names POS-2050; it stays in Gated .*linear-plan move POS-2050/);
  const hotfix = (key) => `postmark-office#50 merged to main as a hotfix and closes ${key}; Hotfixed is set at its tag, by the handler (SHIPPING § 5). The state holds.`;
  for (const was of ['UI-55', 'POS-2050']) {
    const copy = moved({ state: 'In Review', handlerNotes: [hotfix(was)] });
    await handle(ui('closed', { merged: true }), copy);
    assert.deepEqual(copy.calls.map((c) => c[0]), ['comment'], was); assert.match(oneNote(copy), /a train copy of a hotfix that's on main/);
  }
  const other = moved({ state: 'In Review', handlerNotes: [hotfix('UI-5')] });
  await handle(ui('closed', { merged: true }), other);
  assert.deepEqual(other.calls, [['state', 'id-UI-55', 's-On the Train']], "another issue's hotfix holds nothing");
});
test("CORE-416: the number the PR names needn't be the last one the issue had", async () => {
  const L = moved({ state: 'In Review', previousKeys: ['UI-55', 'CORE-9', 'WLD-3'] });
  await handle(ui('closed', { merged: true }), L);
  assert.deepEqual(L.calls, [['state', 'id-UI-55', 's-On the Train']]);
});
test('CORE-416: an answer that never had the number the PR names is still not that issue', async () => {
  for (const previousKeys of [undefined, [], ['UI-5'], ['UI-555']]) {
    const L = moved({ state: 'In Review', previousKeys }), r = await handle(ui('closed', { merged: true }), L);
    assert.deepEqual(L.calls, []); assert.match(r.check.summary, /UI-55 not found on Linear/);
  }
});
test('CORE-416: a PR that names the number the issue has now says nothing of the old one', async () => {
  const L = stubLinear({ 'POS-2050': { state: 'Done', previousKeys: ['UI-55'] } });
  await handle(event('closed', { merged: true, head: 'pos-2050-x', body: 'closes POS-2050' }), L);
  assert.deepEqual(L.calls.map((c) => c[0]), ['comment']); assert.doesNotMatch(L.calls[0][2], /UI-55|old number/);
});
test('CORE-416: a release tag and a Project joining a train follow it too, each with one note', async () => {
  const tag = moved({ state: 'In Review' });
  await handleTag(tagEvent(), { linear: tag, tagPrs: async () => ({ prs: [prOf(ui('closed', { merged: true, base: 'main' }))] }) });
  assert.deepEqual(tag.calls[0], ['state', 'id-UI-55', 's-Hotfixed']); oneNote(tag);
  const join = moved({ state: 'In Review' });
  await handleWith(event('closed', { head: 'project/doorstep', base: 'train/2026-w50', body: '', merged: true }), { linear: join, joinPrs: async () => ({ prs: [prOf(ui('closed', { merged: true, base: 'project/doorstep' }))] }) });
  assert.deepEqual(join.calls[0], ['state', 'id-UI-55', 's-On the Train']); oneNote(join);
});
test('CORE-416: the Linear client asks for the old numbers and hands them on (reads the source: the client needs a real app)', () => {
  const src = readFileSync(new URL('./handler.mjs', import.meta.url), 'utf8');
  assert.match(src, /issue\(id:\$id\)\{ id identifier previousIdentifiers /);
  assert.match(src, /previousKeys: i\.previousIdentifiers,/);
});

// ── POS-1358: a Project's branch, and a join (project/* into train/*) ──
// The join's range is read by the tag's own reader (prsOfRange), from the train's tip before the merge to the Project's head.
const PROJECT = 'project/hodos-table';
const joinEvent = (action = 'closed', o = {}) => event(action, { head: PROJECT, base: 'train/2026-w50', body: '', merged: action === 'closed', mergeSha: 'mmm', headSha: 'hhh', ...o });
function joinApi(over = {}) {
  const routes = {
    [`/repos/${REPO}/git/commits/mmm`]: { parents: [{ sha: 'bbb' }, { sha: 'hhh' }] },
    [`/repos/${REPO}/compare/bbb...hhh`]: { ahead_by: 6, commits: ['Merge pull request #7 from x/wld-7-build', 'wld-7: a build commit', 'Merge pull request #8 from x/wld-8-build', 'Merge pull request #9 from x/take-main', 'Merge pull request #10 from x/wld-10-build', 'Merge branch main'].map((message) => ({ commit: { message } })) },
    [`/repos/${REPO}/pulls/7`]: apiPr(7, { base: PROJECT, head: 'wld-7-build', body: 'closes WLD-7' }),
    [`/repos/${REPO}/pulls/8`]: apiPr(8, { base: PROJECT, head: 'wld-8-build', body: 'closes WLD-8' }),
    [`/repos/${REPO}/pulls/9`]: apiPr(9, { base: PROJECT, head: 'take-main/2026-w50', body: '', title: 'train/2026-w50 takes main at abc' }),
    [`/repos/${REPO}/pulls/10`]: apiPr(10, { base: 'main', head: 'wld-10-build', body: 'closes WLD-10' }),
    ...over,
  };
  const served = [];
  const api = async (path) => { served.push(path); if (!(path in routes)) throw new Error(`unexpected GitHub read ${path}`); return routes[path]; };
  api.served = served;
  return api;
}
const joinDeps = (L, api = joinApi()) => ({ linear: L, joinPrs: (pr) => joinPrsWith(api, pr) });

// CORE-335: until 23 December 2026 this asserted the merge wrote a note and no state ("WLD-51 holds its state").
test('CORE-335: a PR into a Project\'s branch moves its issue on a draft, and to Done at the merge with one note, never twice; an unsure writes no state', async () => {
  const L = stubLinear({ 'WLD-51': { state: 'Queued' } });
  await handle(event('opened', { base: PROJECT, draft: true }), L);
  assert.deepEqual(L.calls, [['state', 'id-WLD-51', 's-Building']], 'a draft into a Project opens Building');
  const ready = stubLinear({ 'WLD-51': { state: 'Building' } });
  await handle(event('ready_for_review', { base: PROJECT }), ready);
  assert.deepEqual(ready.calls, [['state', 'id-WLD-51', 's-In Review']], 'a ready closes into a Project is In Review');
  const merged = stubLinear({ 'WLD-51': { state: 'In Review' } });
  const r = await handle(event('closed', { base: PROJECT, merged: true }), merged);
  assert.deepEqual(merged.calls.map((c) => c.slice(0, 2).concat(c[0] === 'state' ? [c[2]] : [])), [['state', 'id-WLD-51', 's-Done'], ['comment', 'id-WLD-51']], 'the merge writes Done, then one note');
  assert.match(merged.calls[1][2], /merged into project\/hodos-table, a Project's branch, and closes WLD-51: WLD-51 is Done\. Done means the piece is finished, not in force/);
  assert.deepEqual(r.did[0], 'WLD-51: In Review → Done');
  // a redelivered merge: the issue is Done now, so no state is written, and the note isn't posted twice
  const again = stubLinear({ 'WLD-51': { state: 'Done', handlerNotes: [r.note] } });
  await handle(event('closed', { base: PROJECT, merged: true }), again);
  assert.deepEqual(again.calls.filter((c) => c[0] === 'state'), []);
  const unsure = stubLinear({ 'WLD-51': { state: 'In Review' } });
  await handle(event('closed', { base: PROJECT, merged: true, body: 'unsure · WLD-51' }), unsure);
  assert.deepEqual(unsure.calls.map((c) => c[0]), ['comment', 'delegate'], 'an unsure into a Project asks: a note and the ladder, no state');
});
test('POS-1358 control: the same draft into a train still opens the issue to Building', async () => {
  const L = stubLinear({ 'WLD-51': { state: 'Queued' } });
  await handle(event('opened', { draft: true }), L);
  assert.deepEqual(L.calls, [['state', 'id-WLD-51', 's-Building']]);
});
test('POS-1358: the join\'s range is read from the train\'s tip before the merge to the Project\'s head, by the tag\'s reader', async () => {
  const api = joinApi();
  const pr = prOf(joinEvent());
  assert.equal(pr.mergeSha, 'mmm'); assert.equal(pr.headSha, 'hhh');
  const { prs } = await joinPrsWith(api, pr);
  assert.deepEqual(prs.map((p) => [p.number, p.base]), [[7, PROJECT], [8, PROJECT], [9, PROJECT], [10, 'main']]);
  assert.deepEqual(api.served.slice(0, 2), [`/repos/${REPO}/git/commits/mmm`, `/repos/${REPO}/compare/bbb...hhh`]);
});
test('POS-1358: a merged join moves the issue of every PR merged into the Project\'s branch to On the Train, with a note each, and nothing else', async () => {
  const L = stubLinear({ 'WLD-7': { state: 'Building' }, 'WLD-8': { state: 'In Review' }, 'WLD-10': { state: 'In Review' }, 'WLD-51': { state: 'In Review' } });
  const hand = await handleWith(joinEvent(), joinDeps(L));
  assert.deepEqual(L.calls.filter((c) => c[0] === 'state'), [['state', 'id-WLD-7', 's-On the Train'], ['state', 'id-WLD-8', 's-On the Train']]);
  assert.deepEqual(L.calls.filter((c) => c[0] === 'comment').map((c) => c[1]), ['id-WLD-7', 'id-WLD-8']);
  assert.match(L.calls.find((c) => c[0] === 'comment')[2], /postmark-office#51 joined project\/hodos-table to train\/2026-w50, and contains postmark-office#7, which closes WLD-7: WLD-7 is On the Train\./);
  assert.equal(hand.move, null); assert.match(hand.check.summary, /a Project joining a train/);
});
test('POS-1358: the join PR names no issue, so Linear is read only for the range\'s issues', async () => {
  const asked = [], stub = stubLinear({ 'WLD-7': { state: 'Building' }, 'WLD-8': { state: 'In Review' } });
  const L = { ...stub, issue: async (k) => { asked.push(k); return stub.issue(k); } };
  await handleWith(joinEvent('closed', { body: 'closes WLD-51' }), joinDeps(L));
  assert.deepEqual(asked, ['WLD-7', 'WLD-8']);
});
test('POS-1358: a re-run of a merged join is quiet (the issues are On the Train; a note is never posted twice), and a dry run writes nothing', async () => {
  const done = stubLinear({ 'WLD-7': { state: 'On the Train' }, 'WLD-8': { state: 'On the Train' } });
  await handleWith(joinEvent(), joinDeps(done));
  assert.deepEqual(done.calls, []);
  const dry = stubLinear({ 'WLD-7': { state: 'Building' }, 'WLD-8': { state: 'Building' } });
  const r = await handleWith(joinEvent(), joinDeps(dry), { dry: true });
  assert.deepEqual(dry.calls, []); assert.match(r.did[0], /WLD-7: Building → On the Train/);
  const noted = stubLinear({ 'WLD-7': { state: 'Building', handlerNotes: [r.did[1].replace(/^WLD-7: note "/, '').replace(/"$/, '')] }, 'WLD-8': { state: 'Done' } });
  await handleWith(joinEvent(), joinDeps(noted));
  assert.deepEqual(noted.calls.map((c) => c[0]), ['state']);
});
test('POS-1358: the range is read only for a merged join by one of ours: not on open, not closed unmerged, not a stranger\'s, not an ordinary train PR, not a Project\'s branch into main', async () => {
  let reads = 0;
  const L = stubLinear({ 'WLD-7': { state: 'Building' } });
  const deps = { linear: L, joinPrs: async () => { reads += 1; return { prs: [] }; } };
  await handleWith(joinEvent('opened'), deps);
  await handleWith(joinEvent('closed', { merged: false }), deps);
  await handleWith(joinEvent('closed', { author: 'foundoutanyway' }), deps);
  await handleWith(joinEvent('closed', { mergedBy: 'someone-else' }), deps);
  await handleWith(event('closed', { merged: true }), deps);
  await handleWith(joinEvent('closed', { base: 'main' }), deps);
  assert.equal(reads, 0);
  await handleWith(joinEvent(), deps);
  assert.equal(reads, 1);
});
test('POS-1358: a join with no merge commit in the event, a ship-sized range or no reader is a note for a hand, and no Linear client', async () => {
  let made = 0;
  const linear = async () => { made += 1; return null; };
  const bare = await handleWith(joinEvent('closed', { mergeSha: undefined }), { linear, joinPrs: (pr) => joinPrsWith(joinApi(), pr) });
  assert.match(bare.did[0], /no merge commit or head sha/);
  const big = joinApi({ [`/repos/${REPO}/compare/bbb...hhh`]: { ahead_by: 400, commits: Array.from({ length: 250 }, () => ({ commit: { message: 'x (#1)' } })) } });
  const r = await handleWith(joinEvent(), { linear, joinPrs: (pr) => joinPrsWith(big, pr) });
  assert.match(r.did[0], /too many to read as a join; a hand reads it/);
  const none = await handleWith(joinEvent(), { linear });
  assert.match(none.did[0], /no range reader was given/);
  assert.equal(made, 0);
});
test('POS-1358: a team without On the Train fails the step after the other issues are done; any other GitHub failure fails the run before a move', async () => {
  const L = { ...stubLinear({ 'WLD-7': { state: 'Building' }, 'WLD-8': { state: 'Building' } }), stateId: async (_t, n) => (n === 'On the Train' ? null : `s-${n}`) };
  await assert.rejects(() => handleWith(joinEvent(), joinDeps(L)), /WLD-7: team of WLD-7 has no state "On the Train"; WLD-8: team of WLD-8 has no state "On the Train"/);
  const L2 = stubLinear({ 'WLD-7': { state: 'Building' } });
  const whole = joinApi();
  const api = async (path) => { if (path.endsWith('/pulls/8')) throw Object.assign(new Error('HTTP 502'), { status: 502 }); return whole(path); };
  await assert.rejects(() => handleWith(joinEvent(), joinDeps(L2, api)), /502/);
  assert.deepEqual(L2.calls, []);
});

test('#8: a dry run says the note, and a repeat says "note already there"', async () => {
  const first = stubLinear({ 'WLD-51': { state: 'Gated' } });
  const r = await handle(event('ready_for_review'), first, { dry: true });
  assert.deepEqual(first.calls, []); assert.match(r.did[0], /note "/);
  const again = stubLinear({ 'WLD-51': { state: 'Gated', handlerNotes: [r.note] } });
  const r2 = await handle(event('converted_to_draft', { draft: true }), again, { dry: true });
  assert.deepEqual(r2.did, ['WLD-51: note already there']);
});
// ── POS-1417: a run that names an issue and can't find it never ends green ──
const KEY2 = { LINEAR_APP: 'an-id\na-secret' };
/** Linear as the real client meets it, over a stand-in for fetch: the answers are the ones Linear gave on 30 December 2026. `down`:
 *  what the first calls get instead (a status, or 'gone' for no answer at all). */
function wire(issues, down = []) {
  const sent = [], waited = [], left = [...down];
  const answer = (status, body) => ({ status, ok: status < 300, json: async () => body });
  const ask = async (url, init) => {
    const what = /oauth/.test(url) ? 'token' : /^mutation\(\$id:String!,\$s/.test(JSON.parse(init.body).query) ? 'state' : /commentCreate/.test(init.body) ? 'comment' : /issue\(id/.test(init.body) && /^query/.test(JSON.parse(init.body).query) ? 'issue' : 'other';
    sent.push(what);
    const next = typeof left[0] === 'object' ? (left[0].on === what ? left.shift().is : null) : left.shift();
    if (next === 'gone') throw new Error('fetch failed');
    if (next) return answer(next, { errors: [{ message: `HTTP ${next}` }] });
    if (what === 'token') return answer(200, { access_token: 't' });
    const { query, variables: v } = JSON.parse(init.body);
    if (what === 'state' || what === 'comment') return answer(200, { data: {} });
    if (/viewer/.test(query)) return answer(200, { data: { viewer: { id: 'me' } } });
    if (/team\(id/.test(query)) return answer(200, { data: { team: { states: { nodes: STATES.map((name) => ({ id: `s-${name}`, name })) } } } });
    const i = issues[v.id];
    if (!i) return answer(200, { data: null, errors: [{ message: 'Entity not found: Issue', extensions: { type: 'invalid input', code: 'INPUT_ERROR', statusCode: 400 } }] });
    return answer(200, { data: { issue: { id: 'i', identifier: i.key ?? v.id, previousIdentifiers: i.previousKeys ?? [], team: { id: 't' }, state: { name: i.state }, delegate: null, comments: { nodes: [] } } } });
  };
  return { sent, waited, linear: () => linearClient(KEY2, { ask, sleep: async (ms) => { waited.push(ms / 1000); }, log: () => {} }) };
}
const live = (ev, w) => handleWith(ev, { linear: w.linear, files: async () => ['tools/x.mjs'] });

test('POS-1417: a number nobody has fails the check, with its number; one that is there moves (control)', async () => {
  const none = wire({}), r = await live(event('closed', { merged: true }), none);
  assert.equal(r.check.ok, false); assert.match(r.check.summary, /WLD-51 not found on Linear, so nothing moves/); assert.ok(!none.sent.includes('state'));
  const there = wire({ 'WLD-51': { state: 'In Review' } }), ok = await live(event('closed', { merged: true }), there);
  assert.equal(ok.check.ok, true); assert.ok(there.sent.includes('state'));
});
test('POS-1417: a PR closed unmerged is never looked up, at the close or at an edit later; an open one that is edited is (control)', async () => {
  for (const [ev, sent, ok] of [[event('closed'), 0, true], [event('edited', { state: 'closed' }), 0, true], [event('edited', { state: 'open' }), 1, false], [event('edited', { state: 'closed', merged: true }), 1, false]]) {
    const w = wire({}), r = await live(ev, w); assert.deepEqual([w.sent.filter((x) => x === 'issue').length, r.check.ok], [sent, ok], `${ev.action} ${ev.pull_request.state}`);
  }
});
test('POS-1417: an old number Linear follows to its new one (UI-55, now POS-2050) is found, moves, and stays green', async () => {
  const w = wire({ 'UI-55': { key: 'POS-2050', previousKeys: ['POS-2050', 'UI-55'], state: 'In Review' } }), r = await live(ui('closed', { merged: true }), w);
  assert.equal(r.check.ok, true); assert.deepEqual(r.did, ['POS-2050: In Review → On the Train']);
});
test('POS-1417: Linear away for a minute is waited out: no answer, 429 and 5xx, on any call', async () => {
  for (const down of [['gone'], [503, 502, 'gone'], [429], [{ on: 'issue', is: 503 }, { on: 'issue', is: 'gone' }], [{ on: 'state', is: 500 }]]) {
    const w = wire({ 'WLD-51': { state: 'In Review' } }, down), r = await live(event('closed', { merged: true }), w);
    assert.deepEqual([r.check.ok, r.did], [true, ['WLD-51: In Review → On the Train']], JSON.stringify(down)); assert.deepEqual(w.waited, PAUSES.slice(0, down.length));
  }
});
test('POS-1417: Linear away for longer fails the run, by name, after about a minute; so does a refused key, at once', async () => {
  const w = wire({ 'WLD-51': { state: 'In Review' } }, Array(9).fill('gone'));
  await assert.rejects(() => live(event('closed', { merged: true }), w), /Linear can't be reached \(fetch failed\)/);
  assert.deepEqual([w.waited, w.sent.length], [PAUSES, PAUSES.length + 1]); assert.ok(PAUSES.reduce((a, b) => a + b) >= 60);
  const refused = wire({}, [401]);
  await assert.rejects(() => live(event('closed', { merged: true }), refused), /Linear token: HTTP 401/); assert.deepEqual(refused.waited, []);
  // any other refusal of the lookup is the handler's trouble, never read as "that number doesn't exist"
  await assert.rejects(() => live(event('closed', { merged: true }), wire({ 'WLD-51': { state: 'In Review' } }, [{ on: 'issue', is: 400 }])), /Linear: HTTP 400/);
});
// Truey's FIX on #19: a tag or a join asked a new client for each issue, and each waited anew: five issues took 350 s or 750 s,
// and at 300 s GitHub ends the job as "cancelled", which rings nobody.
test('POS-1417: a long outage costs one run its pauses once, however many issues it has, refused or hanging, from the start or from the middle', async () => {
  const keys = [1, 2, 3, 4, 5, 6, 7, 8].map((n) => `WLD-${n}`), issues = Object.fromEntries(keys.map((k) => [k, { state: 'In Review' }]));
  const prs = keys.map((k, i) => prOf(event('closed', { merged: true, base: 'main', head: `hotfix/${i}`, body: `closes ${k}` })));
  const tag = (w) => handleTag(tagEvent(), { linear: w.linear, tagPrs: async () => ({ prs }) });
  const join = (w) => handleWith(event('closed', { merged: true, head: 'project/hearth', body: '' }), { linear: w.linear, joinPrs: async () => ({ prs: prs.map((p) => ({ ...p, base: 'project/hearth' })) }) });
  const okFirst = (n, how) => [...Array(n).fill(0), ...Array(99).fill(how)]; // 0: that call is answered as usual
  for (const run of [tag, join]) for (const how of ['gone', 503]) for (const before of [0, 5]) {
    const w = wire(issues, okFirst(before, how)), said = await run(w).then(() => 'no failure', (e) => e.message);
    for (const k of keys.slice(before ? 1 : 0)) assert.match(said, new RegExp(`${k}: Linear(?: can't be reached| token: HTTP 503|: HTTP 503)`), `${run.name} ${how} ${before}`);
    const seconds = w.waited.reduce((a, b) => a + b, 0) + 20 * (w.sent.length - before); // each unanswered call may hang its 20 seconds
    assert.deepEqual(w.waited, PAUSES); assert.ok(seconds <= 200, `${seconds} s at the worst, of the job's 300`);
  }
  const fine = wire(issues, ['gone']); await tag(fine); assert.equal(fine.sent.filter((x) => x === 'state').length, keys.length, 'control: a short one, and all eight move');
});
test('POS-1417: a comment is never sent twice: one whose answer is lost fails the run, as before', async () => {
  const w = wire({ 'WLD-51': { state: 'Gated' } }, [{ on: 'comment', is: 502 }]);
  await assert.rejects(() => live(event('closed', { merged: true }), w), /502/);
  assert.equal(w.sent.filter((x) => x === 'comment').length, 1);
});
test("POS-1417: a release tag or a join whose PR names a missing issue fails after the others are done", async () => {
  const range = { prs: [prOf(event('closed', { merged: true, base: 'main', head: 'hotfix/a', body: 'closes WLD-404' })), prOf(event('closed', { merged: true, base: 'main', head: 'hotfix/b', body: 'closes WLD-51' }))] };
  const tag = stubLinear({ 'WLD-51': { state: 'In Review' } });
  await assert.rejects(() => handleTag(tagEvent(), { linear: tag, tagPrs: async () => range }), /WLD-404: not found on Linear \(#51 names it\)/);
  assert.deepEqual(tag.calls.filter((c) => c[0] === 'state'), [['state', 'id-WLD-51', 's-Hotfixed']]);
  const inProject = { prs: range.prs.map((p) => ({ ...p, base: 'project/hearth' })) }, joined = stubLinear({ 'WLD-51': { state: 'In Review' } });
  await assert.rejects(() => handleWith(event('closed', { merged: true, head: 'project/hearth', body: '' }), { linear: joined, joinPrs: async () => inProject }), /WLD-404: not found/);
  assert.deepEqual(joined.calls.filter((c) => c[0] === 'state'), [['state', 'id-WLD-51', 's-On the Train']]);
});
test('POS-1417: the whole program without a key: our PR that names an issue fails the "linear" step; everybody else\'s, and one that names none, passes', () => {
  const dir = mkdtempSync(join(tmpdir(), 'handler-1417-'));
  const program = (ev, dry) => { const f = join(dir, 'ev.json'), out = join(dir, 'out'); writeFileSync(f, JSON.stringify(ev)); writeFileSync(out, ''); const env = { ...process.env, HANDLER_DRY: dry, GITHUB_OUTPUT: out, GITHUB_STEP_SUMMARY: '' }; delete env.LINEAR_APP; const r = spawnSync(process.execPath, [fileURLToPath(new URL('./handler.mjs', import.meta.url)), f], { encoding: 'utf8', env }); return [r.status, /check_ok=(\w+)/.exec(readFileSync(out, 'utf8'))?.[1] ?? null, r.stderr]; };
  for (const dry of ['1', '0']) { // until this, the dry one read "not found on Linear" and ended green: that is what postmark-telemetry ran
    const [code, ok, said] = program(event('closed', { merged: true }), dry);
    assert.deepEqual([code, ok], [2, null]); assert.match(said, /no Linear key \(LINEAR_APP is empty/);
    for (const [why, ev] of [["a fork's", event('closed', { merged: true, headRepo: 'someone/postmark-office' })], ["a stranger's", event('opened', { author: 'a-stranger' })], ['no issue named', event('opened', { draft: true, head: 'tidy-up', body: 'a draft' })], ['a STAR number', event('opened', { draft: true, head: 'star-12-x', body: 'closes STAR-12' })], ['closed unmerged', event('closed')], ['closed unmerged, edited later', event('edited', { state: 'closed' })]]) assert.deepEqual(program(ev, dry).slice(0, 2), [0, 'true'], why);
  }
});

// ── Alance merges and opens PRs as alance-starforge[bot] (POS-1915; since 29 December 2026) ──
const ALANCE = 'alance-starforge[bot]';
const W31 = 'train/y1-w31';
test('POS-1915: a merge by Alance into a train moves its issue; the same merge by a stranger does nothing (control)', async () => {
  for (const [mergedBy, calls] of [[ALANCE, [['state', 'id-WLD-51', 's-On the Train']]], ['a-stranger', []]]) {
    const L = stubLinear({ 'WLD-51': { state: 'In Review' } });
    await handle(event('closed', { merged: true, mergedBy, base: W31 }), L);
    assert.deepEqual(L.calls, calls, mergedBy);
  }
});
test("POS-1915: Alance's own PR: marked ready it goes to In Review, back to draft to Building; merged unsure, the issue is Alance's", async () => {
  const after = async (state, ev) => { const L = stubLinear({ 'WLD-51': { state } }); await handle(ev, L); return L.calls.map((c) => (c[0] === 'comment' ? ['comment'] : c)); };
  assert.deepEqual(await after('Building', event('ready_for_review', { author: ALANCE })), [['state', 'id-WLD-51', 's-In Review']]);
  assert.deepEqual(await after('In Review', event('converted_to_draft', { author: ALANCE, draft: true })), [['state', 'id-WLD-51', 's-Building']]);
  assert.deepEqual(await after('In Review', event('closed', { author: ALANCE, merged: true, mergedBy: ALANCE, body: 'unsure · WLD-51' })), [['comment'], ['delegate', 'id-WLD-51', '1f0195d6-bd1d-4f7d-828d-b8c70a746fb0']]);
  assert.deepEqual(await after('Building', event('ready_for_review', { author: 'a-stranger' })), [], 'control');
});
// A tag's range is read when the tag is pushed, so whoever merged a PR in it is judged by the list of that day: a hotfix Alance
// merged before the handler knew the name moves too. The PRs the train carried aren't a tag's to move, whoever merged them: they
// are On the Train, and the ship sets Shipped by hand (README § Known behaviours).
test("POS-1915: a release with Alance's merges in it, from before the handler knew the name or after: the hotfix is Hotfixed, the train's stay On the Train", async () => {
  const merge = (n, by, o) => ({ ...apiPr(n, o), merged_by: { login: by } });
  const range = `/repos/${REPO}/compare/release%2F2026-w47.17...release%2F2026-w47.18`;
  const api = (by) => fakeApi({
    [range]: { ahead_by: 3, commits: ['Merge pull request #2001 from postmark-town/hotfix/x', 'Merge pull request #2002 from postmark-town/wld-2-x', `Merge pull request #2003 from postmark-town/${W31}`].map((message) => ({ commit: { message } })) },
    [`/repos/${REPO}/pulls/2001`]: merge(2001, by, { body: 'closes WLD-1' }),
    [`/repos/${REPO}/pulls/2002`]: merge(2002, by, { body: 'closes WLD-2', base: W31, head: 'wld-2-x' }),
    [`/repos/${REPO}/pulls/2003`]: merge(2003, by, { body: 'The release', head: W31 }),
  });
  for (const [by, states] of [[ALANCE, [['state', 'id-WLD-1', 's-Hotfixed']]], ['a-stranger', []]]) {
    const L = stubLinear({ 'WLD-1': { state: 'In Review' }, 'WLD-2': { state: 'On the Train' } });
    await handleTag(tagEvent(), { linear: L, tagPrs: (repo, tag) => tagPrsWith(api(by), repo, tag) });
    assert.deepEqual(L.calls.filter((c) => c[0] === 'state'), states, by);
  }
});
test("POS-1915: the train itself merged into main, by Alance or anyone, moves nothing", async () => {
  for (const mergedBy of [ALANCE, 'wright-starforge']) {
    const L = stubLinear({ 'WLD-51': { state: 'On the Train' } });
    await handle(event('closed', { author: ALANCE, merged: true, mergedBy, base: 'main', head: W31, body: 'The release' }), L);
    assert.deepEqual(L.calls, [], mergedBy);
  }
});
test("POS-1915: a Project Alance joins to a train: its pieces' issues go On the Train", async () => {
  const piece = prOf(event('closed', { merged: true, mergedBy: ALANCE, base: 'project/hearth', body: 'closes WLD-1', head: 'wld-1-x' }));
  const L = stubLinear({ 'WLD-1': { state: 'In Review' } });
  await handleWith(event('closed', { author: ALANCE, merged: true, mergedBy: ALANCE, base: W31, head: 'project/hearth', body: '' }), { linear: L, joinPrs: async () => ({ prs: [piece] }) });
  assert.deepEqual(L.calls.filter((c) => c[0] === 'state'), [['state', 'id-WLD-1', 's-On the Train']]);
});

// Wright, on #17: a merge on an issue in any waiting state leaves its own note, a second one for a second fact.
const WAITING = ['Gated', 'Needs a Sitting', 'Needs a Decision', 'Needs Doing', 'Needs Checking', "Darko's Call"];
const SAYS = [['closes WLD-51', 'merged and closes WLD-51'], ['unsure · WLD-51', 'merged, unsure whether it finishes WLD-51'], ['no line', 'merged, unsure whether it finishes WLD-51'], ['part 2 of 2 · WLD-51', 'merged and closes WLD-51'], ['part 1 of 2 · WLD-51', 'merged, part 1 of 2 of WLD-51']];
/** The notes left after these events, each seeing the notes before it; nothing but a note is ever written. */
const notesAfter = async (state, ...events) => {
  const handlerNotes = [];
  for (const ev of events) { const L = stubLinear({ 'WLD-51': { state, holder: 'Bevel', handlerNotes: [...handlerNotes] } }); await handle(ev, L); assert.deepEqual(L.calls.filter((c) => c[0] !== 'comment'), [], state); handlerNotes.push(...L.calls.map((c) => c[2])); }
  return handlerNotes;
};
for (const [kind, before, repeats, count] of [['ready, then merged: two notes', 1, 0, 2], ['merged alone: one note', 0, 0, 1], ['the same merge again: nothing more', 1, 2, 2]]) test(`a merge in a waiting state, ${kind}`, async () => {
  for (const state of WAITING) for (const [body, says] of SAYS) {
    const merged = event('closed', { merged: true, body });
    const notes = await notesAfter(state, ...Array(before).fill(event('ready_for_review', { body })), merged, ...Array(repeats).fill(merged));
    assert.equal(notes.length, count, `${state} · ${body}`);
    assert.ok(notes.at(-1).startsWith(`postmark-office#51 ${says}; it stays in ${state} (`), notes.at(-1));
    if (before) assert.ok(notes[0].startsWith(`postmark-office#51 names WLD-51; it stays in ${state} (`), notes[0]);
  }
});

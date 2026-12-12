import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';

const workflow = await readFile(new URL('../../workflows/pr.yml', import.meta.url), 'utf8');

// Policy guard: `head_ref` is chosen by the PR author, so a sync-branch name
// is only trustworthy together with a same-repository head check. Every
// expression that matches a sync branch name must also compare the head repo.
test('every sync head_ref match in pr.yml also requires a same-repo head', () => {
  const lines = workflow.split('\n');
  const matches = lines
    .map((text, index) => ({ text, line: index + 1 }))
    .filter(({ text }) => !text.trimStart().startsWith('#') && /startsWith\(\s*github\.head_ref\s*,\s*'sync\//.test(text));
  assert.ok(matches.length > 0, 'expected the SYNC_BRANCH_EXEMPT expression');
  for (const { text, line } of matches) {
    assert.match(
      text,
      /github\.event\.pull_request\.head\.repo\.full_name\s*==\s*github\.repository/,
      `pr.yml:${line} matches a sync head_ref without a same-repo head check`,
    );
  }
});

test('exemption sites use the single guarded SYNC_BRANCH_EXEMPT flag', () => {
  const stripped = workflow
    .split('\n')
    .filter((line) => !line.trimStart().startsWith('#'))
    .join('\n');
  // Only the job-level definition may name sync branches in an expression.
  assert.equal((stripped.match(/startsWith\(\s*github\.head_ref/g) ?? []).length, 2);
  assert.match(stripped, /env\.SYNC_BRANCH_EXEMPT != 'true'/);
  assert.match(stripped, /env\.SYNC_BRANCH_EXEMPT == 'true'/);
});

test('migration order step passes the head repository to the script', () => {
  const step = workflow.split('- name: Validate migration ordering against target branch')[1].split('\n      - name:')[0];
  assert.match(step, /GITHUB_HEAD_REPOSITORY:\s*\$\{\{\s*github\.event\.pull_request\.head\.repo\.full_name\s*\}\}/);
});

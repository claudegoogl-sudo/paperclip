#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const MIGRATIONS_DIRECTORY = 'packages/db/src/migrations/';
const MIGRATION_FILE_PATTERN = /^packages\/db\/src\/migrations\/(\d{4})_[^/]+\.sql$/;

function parseMigration(file) {
  const match = file.match(MIGRATION_FILE_PATTERN);
  return match ? { file, number: Number.parseInt(match[1], 10) } : null;
}

function formatMigrationNumber(number) {
  return String(number).padStart(4, '0');
}

function migrationSlug(file) {
  return file.split('/').pop().replace(/^\d{4}_/, '');
}

// Sync branches: `sync/upstream-<tag>` (the upstream-sync routine) and
// `sync/v20<yy>.<tag>` (hand-cut, e.g. `sync/v2026.1117.0`). Keep in step with the
// SYNC_BRANCH_EXEMPT condition in .github/workflows/pr.yml.
//
// The branch name alone is attacker-controlled (a fork PR can name its head
// anything), so the exemption also requires the head repository to be this
// repository. A missing or different head repo fails closed.
export function isSyncHeadRef(ref, headRepo, baseRepo) {
  if (!headRepo || !baseRepo) return false;
  if (headRepo.toLowerCase() !== baseRepo.toLowerCase()) return false;
  return /^sync\/(upstream-|v20\d\d\.)/.test(ref ?? '');
}

export function checkMigrationOrder(baseMigrationFiles, prMigrationFiles, opts = {}) {
  const invalidFiles = [...baseMigrationFiles, ...prMigrationFiles]
    .filter((file) => !parseMigration(file));

  if (invalidFiles.length > 0) {
    return {
      passed: false,
      message: [
        'Migration SQL files must start with a 4-digit number:',
        ...invalidFiles.map((file) => `- ${file}`),
      ].join('\n'),
    };
  }

  if (prMigrationFiles.length === 0) {
    return { passed: true, message: 'No new migrations in this PR.' };
  }

  const baseMigrations = baseMigrationFiles.map(parseMigration);
  const prMigrations = prMigrationFiles.map(parseMigration);
  const latestBaseMigration = baseMigrations.reduce(
    (latest, migration) => migration.number > latest.number ? migration : latest,
    { file: '(none)', number: -1 },
  );

  // Fork-local sync patch (upstream PR #12433 has no sync concept). An
  // upstream-sync merge interleaves upstream's new migrations with the
  // fork's own renumbered block, so the append-only numbering rule below
  // can never hold for a sync head. The invariant that matters instead is
  // losslessness: every base migration survives on the head side, where
  // surviving means its slug (filename minus the 4-digit number) appears
  // among the added files after a renumber. Duplicate numbers and journal
  // alignment stay the job of check:migrations.
  // syncHead is caller-supplied (main() derives it from GITHUB_HEAD_REF).
  // The library function itself must not read the environment: the
  // quality-gate tests run inside a sync-branch workflow where
  // GITHUB_HEAD_REF is set, and ambient detection would silently flip the
  // append-only assertions off for every test that omits opts.
  if (opts.syncHead) {
    const addedSlugs = new Set(prMigrations.map((migration) => migrationSlug(migration.file)));
    const lost = (opts.deletedBaseFiles ?? [])
      .map(parseMigration)
      .filter((migration) => migration && !addedSlugs.has(migrationSlug(migration.file)));
    if (lost.length > 0) {
      return {
        passed: false,
        message: [
          'Sync merge lost base migrations. A renumbered migration must keep its slug:',
          ...lost.map((migration) => `- ${migration.file}`),
        ].join('\n'),
      };
    }
    const renumbered = (opts.deletedBaseFiles ?? []).length;
    return {
      passed: true,
      message: [
        `Sync merge: upstream migrations interleave with the fork block (base tip ${latestBaseMigration.file}).`,
        `${renumbered} base migration(s) renumbered, none lost.`,
      ].join('\n'),
    };
  }

  const outOfOrder = prMigrations.filter(
    (migration) => migration.number <= latestBaseMigration.number,
  );

  if (outOfOrder.length === 0) {
    return {
      passed: true,
      message: `All new migrations follow ${latestBaseMigration.file}.`,
    };
  }

  const nextNumber = formatMigrationNumber(latestBaseMigration.number + 1);
  return {
    passed: false,
    message: [
      `The target branch already contains migrations through ${latestBaseMigration.file}.`,
      'This PR adds migration numbers that would be inserted into or collide with that history:',
      ...outOfOrder.map((migration) => `- ${migration.file}`),
      '',
      `Update from the target branch, then renumber this PR's migrations starting at ${nextNumber}`,
      'in their intended order. Keep each SQL filename, matching meta snapshot, and',
      'packages/db/src/migrations/meta/_journal.json entry aligned, then push again.',
      'Migration numbers are append-only and cannot reuse a number already present on the target branch.',
    ].join('\n'),
  };
}

/**
 * Judges whether the migrations a PR adds can be applied while the previous
 * release is still running. `unknown` or `requires_staging` without an
 * in-file override fails.
 */
export async function checkMigrationCompatibility(migrations, { priorMigrationSql, executorSource } = {}) {
  // Type-stripped by Node: the policy job runs before dependencies are installed.
  const { checkNewMigrationCompatibility, parseNonTransactionalMigrations } = await import(
    new URL('../../packages/db/src/migration-compatibility.ts', import.meta.url).href
  );
  // `executorSource` is the text of packages/db/src/client.ts. It names the
  // migrations that run outside a transaction, which CONCURRENTLY needs.
  const nonTransactionalMigrations = executorSource === undefined
    ? undefined
    : parseNonTransactionalMigrations(executorSource);
  if (nonTransactionalMigrations === null) {
    return {
      passed: false,
      errors: ['MIGRATIONS_WITH_TOP_LEVEL_STATEMENTS was not found in packages/db/src/client.ts, so CONCURRENTLY migrations cannot be checked.'],
      notices: [],
    };
  }
  const { passed, errors, notices } = checkNewMigrationCompatibility(migrations, {
    priorMigrationSql,
    nonTransactionalMigrations,
  });
  return { passed, errors, notices };
}

function gitPaths(args) {
  return execFileSync('git', args, { encoding: 'utf8' })
    .split('\0')
    .filter(Boolean);
}

function escapeWorkflowCommand(message) {
  return message
    .replaceAll('%', '%25')
    .replaceAll('\r', '%0D')
    .replaceAll('\n', '%0A');
}

async function main() {
  const [baseSha, headSha] = process.argv.slice(2);
  const shaPattern = /^[0-9a-f]{40}$/i;
  if (!shaPattern.test(baseSha ?? '') || !shaPattern.test(headSha ?? '')) {
    console.error('Usage: check-pr-migration-order.mjs <40-character base SHA> <40-character head SHA>');
    process.exit(2);
  }

  const baseMigrationFiles = gitPaths([
    'ls-tree', '-r', '--name-only', '-z', baseSha, '--', MIGRATIONS_DIRECTORY,
  ]).filter((file) => file.endsWith('.sql'));
  const prMigrationFiles = gitPaths([
    'diff', '--name-only', '--no-renames', '--diff-filter=A', '-z', `${baseSha}...${headSha}`, '--',
    MIGRATIONS_DIRECTORY,
  ]).filter((file) => file.endsWith('.sql'));
  const deletedBaseFiles = gitPaths([
    'diff', '--name-only', '--no-renames', '--diff-filter=D', '-z', `${baseSha}...${headSha}`, '--',
    MIGRATIONS_DIRECTORY,
  ]).filter((file) => file.endsWith('.sql'));
  const result = checkMigrationOrder(baseMigrationFiles, prMigrationFiles, {
    deletedBaseFiles,
    syncHead: isSyncHeadRef(
      process.env.GITHUB_HEAD_REF,
      process.env.GITHUB_HEAD_REPOSITORY,
      process.env.GITHUB_REPOSITORY,
    ),
  });

  if (!result.passed) {
    console.error(
      `::error title=Migration numbers must follow the target branch::${escapeWorkflowCommand(result.message)}`,
    );
    console.error(result.message);
    process.exit(1);
  }
  console.log(result.message);

  if (prMigrationFiles.length === 0) return;
  // The checkout is the merge of the PR into the target branch, so it holds
  // the target branch's migrations and the migrator source.
  const root = fileURLToPath(new URL('../../', import.meta.url));
  const compatibility = await checkMigrationCompatibility(
    [...prMigrationFiles].sort().map((file) => ({
      fileName: file,
      sql: execFileSync('git', ['show', `${headSha}:${file}`], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 }),
    })),
    {
      priorMigrationSql: [...baseMigrationFiles].sort()
        .filter((file) => existsSync(`${root}${file}`))
        .map((file) => readFileSync(`${root}${file}`, 'utf8')),
      executorSource: readFileSync(`${root}packages/db/src/client.ts`, 'utf8'),
    },
  );
  for (const notice of compatibility.notices) {
    console.log(`::notice title=Migration compatibility::${escapeWorkflowCommand(notice)}`);
    console.log(notice);
  }
  for (const error of compatibility.errors) {
    console.error(
      `::error title=Migration is not classified as safe under the running release::${escapeWorkflowCommand(error)}`,
    );
    console.error(error);
  }
  if (!compatibility.passed) process.exit(1);
  console.log('Every new migration is classified for application under the running release.');
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  await main();
}

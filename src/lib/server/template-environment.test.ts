import { describe, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { templateEnvironment } from './template-environment';

const environment = JSON.stringify([
  { key: 'DB_HOST', value: 'db.internal', secret: false },
  { key: 'DB_PASSWORD', value: 'hunter2', secret: true },
  { key: 'PLAIN', value: 'x' },
]);
const redacted = [
  { key: 'DB_HOST', value: 'db.internal', secret: false },
  { key: 'DB_PASSWORD', value: '', secret: true },
  { key: 'PLAIN', value: 'x' },
];

describe('templateEnvironment', () => {
  test('keeps every variable and empties only secret values', () => {
    expect(JSON.parse(templateEnvironment(environment)!)).toEqual(redacted);
  });

  test('keeps nothing of a block it cannot read per variable', () => {
    expect(templateEnvironment('{not json')).toBeNull();
    expect(templateEnvironment('{"DB_PASSWORD":"hunter2"}')).toBeNull();
    expect(templateEnvironment(null)).toBeNull();
  });
});

describe('migration 0012', () => {
  test('empties secret values in templates saved before the redaction', () => {
    const db = new Database(':memory:');
    db.run('CREATE TABLE application_templates (id TEXT PRIMARY KEY, environment TEXT)');
    const insert = db.prepare('INSERT INTO application_templates VALUES (?, ?)');
    insert.run('array', environment);
    insert.run('object', '{"DB_PASSWORD":"hunter2"}');
    insert.run('broken', '{not json');
    insert.run('empty', null);

    db.run(readFileSync(join(import.meta.dir, '../../../drizzle/0012_template_secret_values.sql'), 'utf8'));

    const rows = Object.fromEntries((db.query('SELECT id, environment FROM application_templates').all() as
      Array<{ id: string; environment: string | null }>).map((row) => [row.id, row.environment]));
    expect(JSON.parse(rows.array!)).toEqual(redacted);
    expect(rows.object).toBeNull();
    expect(rows.broken).toBeNull();
    expect(rows.empty).toBeNull();
  });
});

import { expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { readFileSync } from 'node:fs';
import journal from '../../../drizzle/meta/_journal.json';

test('control-plane migration preserves worker identity and acknowledgements and still invalidates changed routes', () => {
  const db = new Database(':memory:');
  try {
    const apply = (tag: string) => db.exec(readFileSync(`drizzle/${tag}.sql`, 'utf8'));
    for (const { idx, tag } of journal.entries) if (idx < 14) apply(tag);
    db.exec(`INSERT INTO workers
      (id, name, hostname, ssh_user, podman_api_url, created_at, routing_mode,
       config_token, config_fetched_at, config_applied_hash, routing_revision, oidc_client_secret)
      VALUES ('w','worker','host','user','https://host',1,'http','token',42,'ack',7,'secret')`);
    apply('0014_control_plane_routing');
    const worker = () => db.query('SELECT * FROM workers').get();
    expect(worker()).toMatchObject({ config_token: 'token', config_fetched_at: 42,
      config_applied_hash: 'ack', routing_revision: 7, oidc_client_secret: 'secret' });
    expect(worker()).not.toHaveProperty('routing_mode');
    expect(worker()).not.toHaveProperty('oidc_applied_at');
    db.exec("UPDATE workers SET base_domain = 'apps.example.com'");
    expect(worker()).toMatchObject({ config_applied_hash: null, routing_revision: 8 });
    expect(db.query('PRAGMA foreign_key_check').all()).toEqual([]);
  } finally {
    db.close();
  }
});

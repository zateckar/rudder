/**
 * Reading CrowdSec's decisions.
 *
 * Two mistakes are recorded here because both shipped. The first: reporting an
 * empty list when the question could not be asked, which the page rendered as
 * "all clear" while three bans were live — one of them on the operator reading
 * it. The second: reading `cscli decisions list -o json` as a flat list of
 * decisions when it is a list of *alerts*, each carrying the decisions it
 * produced. `scenario` exists at both levels, so that version looked half-right —
 * Reason filled in, everything else blank — and the id it took was the alert's,
 * which would have deleted the wrong row.
 */
import { describe, expect, test } from 'bun:test';
import {
  crowdsecReadError,
  crowdsecUnavailable,
  decisionsFromExec,
  groupAppsecBySource,
  isRestartSymptom,
  openCrowdsec,
  parseAppsecAlerts,
  readRecentAlerts,
  parseBanHistory,
  parseDecisions,
} from './crowdsec';

/** An alert shaped the way a live worker really emits it. */
const ALERT = {
  id: 10657,
  scenario: 'crowdsecurity/http-probing',
  source: {
    as_name: 'GOOGLE-CLOUD-PLATFORM',
    as_number: '396982',
    cn: 'IT',
    ip: '34.17.159.73',
    scope: 'Ip',
    value: '34.17.159.73',
  },
  decisions: [
    {
      duration: '3h58m7s',
      id: 19998305,
      origin: 'crowdsec',
      scenario: 'crowdsecurity/http-probing',
      scope: 'Ip',
      simulated: false,
      type: 'ban',
      value: '34.17.159.73',
    },
  ],
  events: [{ meta: [{ key: 'http_path', value: '/www/.git/config' }] }],
};

/**
 * Reading CrowdSec while it is restarting.
 *
 * Applying a rule exclusion restarts CrowdSec on the worker — AppSec
 * configuration is only read at startup — and on a live worker that takes about
 * twenty seconds. Anyone who presses the button and then refreshes the page
 * lands in that window, so it is a normal state of the feature rather than a
 * fault, and the two ways it surfaced were both reaching the browser verbatim.
 */
describe('reading CrowdSec while it restarts', () => {
  test('a container that is not running is a restart, not a missing worker', () => {
    // Found in any state, because the lookup passes `all: true` — so "present"
    // was never the same as "can be asked anything".
    expect(crowdsecUnavailable({ State: 'exited' })).toContain('restarting');
    expect(crowdsecUnavailable({ State: 'created' })).toContain('restarting');
    expect(crowdsecUnavailable(null)).toBe('CrowdSec is not running on this worker.');
  });

  test('a running container is not an excuse to skip the read', () => {
    expect(crowdsecUnavailable({ State: 'running' })).toBeNull();
    // An unrecognised state is left to the exec to judge. Inventing an outage
    // from a string Podman changed the spelling of is the same mistake pointing
    // the other way.
    expect(crowdsecUnavailable({ State: 'some-future-state' })).toBeNull();
    expect(crowdsecUnavailable({})).toBeNull();
  });

  test("names the restart instead of passing on Podman's words", () => {
    // Verbatim from the worker, on an application page, in red.
    const podman = new Error(
      'Podman API error: 500 - {"cause":"container state improper","message":"can only ' +
        'create exec sessions on running containers: container state improper","response":500}',
    );
    expect(crowdsecReadError(podman)).toContain('restarting');
    expect(crowdsecReadError(podman)).not.toContain('container state improper');
  });

  test('a connection cut mid-command says so, and says what to do', () => {
    // The same restart, a moment earlier: the exec was already running and the
    // container went away under it. Node calls that `aborted`, which reached
    // the page as "Could not reach the worker: aborted" — naming neither the
    // cause nor the remedy, and reading like the worker is down.
    for (const message of ['aborted', 'socket hang up', 'read ECONNRESET']) {
      const said = crowdsecReadError(new Error(message));
      expect(said, message).toContain('Refresh shortly');
      expect(said, message).not.toBe(`Could not reach the worker: ${message}`);
    }
  });

  test('anything else keeps its own words', () => {
    // The translation is for two known cases. A failure nobody has seen before
    // must not be flattened into a reassuring one.
    expect(crowdsecReadError(new Error('certificate has expired'))).toBe(
      'Could not reach the worker: certificate has expired',
    );
  });
});

/**
 * Waiting the restart out instead of reporting it.
 *
 * Naming the restart was an improvement on passing Podman's words through, but
 * it is still an error message for something nobody needs to act on: the
 * operator pressed a button, the worker applied it up to a minute later, and
 * every read in the twenty seconds that follows came back red telling them to
 * refresh. So the wait moved to the server, which knows how long it is for.
 */
describe('openCrowdsec', () => {
  /** A clock that only moves when something sleeps, so tests do not. */
  function clock() {
    let t = 0;
    return {
      now: () => t,
      sleep: async (ms: number) => {
        t += ms;
      },
    };
  }

  const running = (id: string) => ({ Id: id, Names: ['/crowdsec'], State: 'running' });
  const exited = (id: string) => ({ Id: id, Names: ['/crowdsec'], State: 'exited' });

  /** Records which container each command was run against. */
  function fakeClient(
    states: Array<any[]>,
    exec: (id: string, cmd: string[]) => Promise<any>,
  ) {
    const listed: Array<any[]> = [...states];
    return {
      execCalls: [] as string[],
      listContainers: async () => (listed.length > 1 ? listed.shift()! : listed[0]),
      execContainerHttp: async function (this: any, id: string, cmd: string[]) {
        this.execCalls.push(id);
        return exec(id, cmd);
      },
    };
  }

  test('the four shapes of a restart are one thing', () => {
    // Where in the restart the request landed decides which of these comes back,
    // and all four mean "ask again in a moment".
    expect(isRestartSymptom(new Error('aborted'))).toBe(true);
    expect(isRestartSymptom(new Error('can only create exec sessions on running containers'))).toBe(
      true,
    );
    expect(isRestartSymptom(new Error('no such container'))).toBe(true);
    expect(isRestartSymptom(Object.assign(new Error('read'), { code: 'ECONNRESET' }))).toBe(true);

    // Everything this returns true for is retried, so a worker that is genuinely
    // refusing must not be in here: one clear error beats a slow one.
    expect(isRestartSymptom(new Error('certificate has expired'))).toBe(false);
    expect(isRestartSymptom(new Error('401 Unauthorized'))).toBe(false);
  });

  test('waits for the container the restart produced, and uses that one', async () => {
    const { now, sleep } = clock();
    // Stopped, gone entirely while `podman rm -f` runs, then a *new* container:
    // the unit replaces it, so the id the session opened with is dead for good.
    const client = fakeClient(
      [[exited('old')], [], [running('new')]],
      async () => ({ stdout: 'null', stderr: '', exitCode: 0, exitCodeKnown: true }),
    );

    const session = await openCrowdsec(client as any, { now, sleep, pollMs: 1_000 });
    expect(session.error).toBeNull();

    await session.exec(['cscli', 'decisions', 'list', '-o', 'json']);
    expect(client.execCalls).toEqual(['new']);
  });

  test('a command cut mid-restart is retried against the new container', async () => {
    const { now, sleep } = clock();
    let attempt = 0;
    const client = fakeClient([[running('old')], [running('new')]], async () => {
      // The exec was already running when the container went away. Node calls
      // that `aborted`, and it used to end the read.
      if (attempt++ === 0) throw new Error('aborted');
      return { stdout: '[]', stderr: '', exitCode: 0, exitCodeKnown: true };
    });

    const session = await openCrowdsec(client as any, { now, sleep, pollMs: 1_000 });
    const result = await session.exec(['cscli', 'alerts', 'list']);

    expect(result.stdout).toBe('[]');
    expect(client.execCalls).toEqual(['old', 'new']);
  });

  test('gives up at the deadline with the failure it actually had', async () => {
    const { now, sleep } = clock();
    const client = fakeClient([[running('one')]], async () => {
      throw new Error('aborted');
    });

    const session = await openCrowdsec(client as any, {
      now,
      sleep,
      pollMs: 1_000,
      waitMs: 3_000,
    });

    // Rethrown rather than translated here: `crowdsecReadError` is what turns it
    // into a sentence, and swallowing it would leave the page reassured.
    await expect(session.exec(['cscli', 'decisions', 'list'])).rejects.toThrow('aborted');
    expect(now()).toBe(3_000);
  });

  test('a worker without CrowdSec answers promptly rather than waiting it out', async () => {
    const { now, sleep } = clock();
    const client = fakeClient([[]], async () => ({
      stdout: '',
      stderr: '',
      exitCode: 0,
      exitCodeKnown: true,
    }));

    const session = await openCrowdsec(client as any, { now, sleep, pollMs: 1_000 });

    // No container is given the length of a `podman rm -f`, not the length of a
    // restart: on a worker that never had CrowdSec it is never coming back, and
    // every page load would have hung for the full budget first.
    expect(session.error).toBe('CrowdSec is not running on this worker.');
    expect(session.restarting).toBe(false);
    expect(now()).toBeLessThanOrEqual(3_000);
  });

  test('a container that stays down is a restart, not a missing worker', async () => {
    const { now, sleep } = clock();
    const client = fakeClient([[exited('one')]], async () => ({
      stdout: '',
      stderr: '',
      exitCode: 0,
      exitCodeKnown: true,
    }));

    const session = await openCrowdsec(client as any, {
      now,
      sleep,
      pollMs: 1_000,
      waitMs: 3_000,
    });

    expect(session.error).toContain('restarting');
    // Which is what the page reloads itself on, rather than showing red.
    expect(session.restarting).toBe(true);
  });
});

describe('parseDecisions', () => {
  test('fills every column the table shows', () => {
    // The regression this exists for: Reason alone populated, because it is the
    // one field that also exists on the alert.
    expect(parseDecisions(JSON.stringify([ALERT]), 0)).toEqual([
      {
        id: 19998305,
        source: 'crowdsec',
        scope: 'Ip',
        value: '34.17.159.73',
        reason: 'crowdsecurity/http-probing',
        type: 'ban',
        duration: '3h58m7s',
        country: 'IT',
        asName: 'GOOGLE-CLOUD-PLATFORM',
      },
    ]);
  });

  test('takes the decision id, not the alert id', () => {
    // Both are called `id` at different levels of one document. The alert's is a
    // plausible number that `cscli decisions delete --id` will not match.
    const [d] = parseDecisions(JSON.stringify([ALERT]), 0)!;
    expect(d.id).toBe(19998305);
    expect(d.id).not.toBe(ALERT.id);
  });

  test('flattens several decisions from one alert', () => {
    const alert = {
      ...ALERT,
      decisions: [
        { ...ALERT.decisions[0], id: 1, value: '10.0.0.1' },
        { ...ALERT.decisions[0], id: 2, value: '10.0.0.2' },
      ],
    };
    expect(parseDecisions(JSON.stringify([alert]), 0)!.map((d) => [d.id, d.value])).toEqual([
      [1, '10.0.0.1'],
      [2, '10.0.0.2'],
    ]);
  });

  test('an alert that banned nothing contributes no rows', () => {
    expect(parseDecisions(JSON.stringify([{ ...ALERT, decisions: [] }]), 0)).toEqual([]);
  });

  test('falls back to the alert source when a decision omits its own', () => {
    const alert = { ...ALERT, decisions: [{ id: 5, origin: 'cscli', type: 'ban', duration: '1h' }] };
    const [d] = parseDecisions(JSON.stringify([alert]), 0)!;
    expect(d.value).toBe('34.17.159.73');
    expect(d.reason).toBe('crowdsecurity/http-probing');
  });

  test('reads a flat decision list too, recognised by shape not by version', () => {
    // So a cscli upgrade that changes the envelope cannot quietly empty the
    // table — the failure mode this whole file exists because of.
    const flat = [{ id: 42, origin: 'cscli', scope: 'Ip', value: '1.2.3.4', type: 'ban', duration: '4h', scenario: 'manual' }];
    expect(parseDecisions(JSON.stringify(flat), 0)).toEqual([
      {
        id: 42,
        source: 'cscli',
        scope: 'Ip',
        value: '1.2.3.4',
        reason: 'manual',
        type: 'ban',
        duration: '4h',
        country: '',
        asName: '',
      },
    ]);
  });

  test('`null` from cscli is an answer meaning none, not a failure', () => {
    // What an actually-clear worker prints. It has to reach the page as
    // "all clear" rather than as "could not read".
    expect(parseDecisions('null', 0)).toEqual([]);
    expect(parseDecisions('', 0)).toEqual([]);
    expect(parseDecisions('  \n', 0)).toEqual([]);
  });

  test('a non-zero exit is no answer at all, and says so', () => {
    // Distinct from `[]`. The caller turns null into "could not read decisions"
    // and an empty array into "all clear"; collapsing them is the original bug.
    expect(parseDecisions('', 1)).toBeNull();
    expect(parseDecisions(JSON.stringify([ALERT]), 1)).toBeNull();
  });

  test('unparseable or unexpected output is no answer either', () => {
    for (const bad of ['not json', '{"error":"nope"}', '"string"', '42']) {
      expect(parseDecisions(bad, 0), bad).toBeNull();
    }
  });
});

/**
 * Judging a whole `cscli` run, not just its stdout.
 *
 * The tab reported "could not read decisions" on an occasional refresh with no
 * further detail, because a failed exec, a refusing cscli and unreadable output
 * all collapsed into one null. Two things came out of that: the reason now
 * travels to the page, and `exitCodeKnown` distinguishes a command that
 * succeeded from one whose status was never read back — the exec output and the
 * exit code come over two separate connections, and the second can fail alone.
 */
describe('decisionsFromExec', () => {
  const ok = { stdout: JSON.stringify([ALERT]), stderr: '', exitCode: 0, exitCodeKnown: true };

  test('a good run yields decisions and no error', () => {
    const read = decisionsFromExec(ok);
    expect(read.error).toBeNull();
    expect(read.decisions).toHaveLength(1);
  });

  test('output stands even when the exit code was never read back', () => {
    // The regression this exists for. `/exec/{id}/start` hijacks the
    // connection, so the follow-up status GET can lose a race with the worker
    // closing it — while 77KB of perfectly good JSON is already in hand.
    const read = decisionsFromExec({ ...ok, exitCodeKnown: false, exitCodeError: 'ECONNRESET' });
    expect(read.error).toBeNull();
    expect(read.decisions).toHaveLength(1);
  });

  test('but an unconfirmed empty result is not "all clear"', () => {
    // Nothing printed and no status: nothing was learned. Rendering this as an
    // empty list is the reassurance-without-an-answer bug returning.
    const read = decisionsFromExec({
      stdout: '',
      stderr: '',
      exitCode: 0,
      exitCodeKnown: false,
      exitCodeError: 'socket hang up',
    });
    expect(read.decisions).toEqual([]);
    expect(read.error).toContain('never confirmed');
    expect(read.error).toContain('socket hang up');
  });

  test('a confirmed empty result is "all clear"', () => {
    expect(decisionsFromExec({ stdout: 'null', stderr: '', exitCode: 0, exitCodeKnown: true }))
      .toEqual({ decisions: [], error: null });
  });

  test("cscli's own complaint is what the operator gets to read", () => {
    const read = decisionsFromExec({
      stdout: '',
      stderr: 'level=fatal msg="unable to query decisions: dial tcp 127.0.0.1:8080: connect: connection refused"',
      exitCode: 1,
      exitCodeKnown: true,
    });
    expect(read.decisions).toEqual([]);
    expect(read.error).toContain('connection refused');
  });

  test('a silent failure still says something', () => {
    const read = decisionsFromExec({ stdout: '', stderr: '', exitCode: 2, exitCodeKnown: true });
    expect(read.error).toContain('2');
  });

  test('output it cannot parse is named as such, not as a read failure', () => {
    const read = decisionsFromExec({
      stdout: '{"unexpected":"envelope"}',
      stderr: '',
      exitCode: 0,
      exitCodeKnown: true,
    });
    expect(read.decisions).toEqual([]);
    expect(read.error).toContain('could not parse');
  });

  test('treats a missing exitCodeKnown as known, for callers not passing it', () => {
    expect(decisionsFromExec({ stdout: 'null', stderr: '', exitCode: 0 }).error).toBeNull();
    expect(decisionsFromExec({ stdout: '', stderr: '', exitCode: 1 }).error).not.toBeNull();
  });
});

/**
 * Which rules actually fired.
 *
 * A decision cannot answer this. Its `rule_name` is the first id in the chain —
 * on a live worker, `native_rule:901340`, a CRS *initialisation* rule that does
 * nothing when disabled. Every fixture here is shaped from real production
 * output for that reason: the whole feature is worthless if it surfaces the
 * same misleading field the decisions table already did.
 */
const APPSEC_ALERT = {
  id: 10683,
  scenario: 'crowdsecurity/crowdsec-appsec-outofband',
  source: { scope: 'Ip', value: '178.209.129.231', cn: 'CZ' },
  events: [
    {
      meta: [
        { key: 'datasource_type', value: 'appsec' },
        { key: 'service', value: 'appsec' },
        { key: 'rule_ids', value: '[901340 911100 932130 942100 949110 980170]' },
        { key: 'rule_name', value: 'native_rule:901340' },
        { key: 'source_ip', value: '178.209.129.231' },
        { key: 'target_host', value: 'projectsend.gamma.apps.skoda-api.com' },
        { key: 'target_uri', value: '/uploads/01a04d01/parts/1?expires=1788000107&signature=5b3b' },
      ],
    },
  ],
};

/**
 * The *other* shape, and the more common one — copied from a live alert on
 * alpha. One event per rule, `target_fqdn` instead of `target_host`, a human
 * `message`, and **no `datasource_type` at all**, which is what the first
 * version of the parser filtered on. Gamma held 5 alerts of the shape above
 * and 350+ of this one, so that filter hid almost everything.
 */
const SCORED_ALERT = {
  scenario: 'anomaly score out-of-band: sql_injection: 10, lfi: 70, rce: 30, anomaly: 110, ',
  source: { scope: 'Ip', value: '20.166.29.62', cn: 'IE' },
  events: [
    {
      meta: [
        { key: 'rule_name', value: 'native_rule:901340' },
        { key: 'message', value: 'Enabling body inspection' },
        { key: 'uri', value: '/?id=1%27+OR+%271%27%3D%271&f=../../../etc/passwd' },
        { key: 'target_fqdn', value: 'routecheck.alpha.apps.skoda-api.com' },
      ],
    },
    {
      meta: [
        { key: 'rule_name', value: 'native_rule:930100' },
        { key: 'message', value: 'Path Traversal Attack (/../) or (/.../)' },
        { key: 'uri', value: '/?id=1%27+OR+%271%27%3D%271&f=../../../etc/passwd' },
        { key: 'target_fqdn', value: 'routecheck.alpha.apps.skoda-api.com' },
      ],
    },
    {
      meta: [
        { key: 'rule_name', value: 'native_rule:949110' },
        { key: 'message', value: 'Inbound Anomaly Score Exceeded' },
        { key: 'uri', value: '/?id=1%27+OR+%271%27%3D%271&f=../../../etc/passwd' },
        { key: 'target_fqdn', value: 'routecheck.alpha.apps.skoda-api.com' },
      ],
    },
  ],
};

describe('parseAppsecAlerts', () => {
  test('surfaces every rule that scored, not just the one CrowdSec names', () => {
    const [a] = parseAppsecAlerts(JSON.stringify([APPSEC_ALERT]), 0)!;
    expect(a.ruleIds).toEqual([901340, 911100, 932130, 942100, 949110, 980170]);
    // 949110 is "Inbound Anomaly Score Exceeded" — the one that actually fires.
    // It is reachable here and is not reachable from a decision at all.
    expect(a.ruleIds).toContain(949110);
  });

  test('carries the host and path that make a match judgeable', () => {
    const [a] = parseAppsecAlerts(JSON.stringify([APPSEC_ALERT]), 0)!;
    expect(a.host).toBe('projectsend.gamma.apps.skoda-api.com');
    expect(a.uri).toStartWith('/uploads/');
    expect(a.sourceIp).toBe('178.209.129.231');
  });

  test('keeps repeats rather than collapsing them', () => {
    // These used to be deduplicated so the table would not fill with copies.
    // But the number of copies *is* the signal — a rule firing ninety times
    // against one address is the culprit, and one firing once beside it is
    // noise. `groupAppsecBySource` turns them into counts.
    const many = [APPSEC_ALERT, APPSEC_ALERT, APPSEC_ALERT];
    expect(parseAppsecAlerts(JSON.stringify(many), 0)).toHaveLength(3);
  });

  test('ignores log-derived alerts, which have no rule to disable', () => {
    const probing = {
      scenario: 'crowdsecurity/http-probing',
      source: { value: '1.2.3.4' },
      events: [{ meta: [{ key: 'http_path', value: '/.env' }] }],
    };
    expect(parseAppsecAlerts(JSON.stringify([probing]), 0)).toEqual([]);
  });

  test('keeps a named rule when there are no numeric ids', () => {
    const vpatch = {
      events: [
        {
          meta: [
            { key: 'datasource_type', value: 'appsec' },
            { key: 'rule_name', value: 'crowdsecurity/vpatch-git-config' },
            { key: 'target_host', value: 'app.example.com' },
          ],
        },
      ],
    };
    const [a] = parseAppsecAlerts(JSON.stringify([vpatch]), 0)!;
    expect(a.ruleNames).toEqual(['crowdsecurity/vpatch-git-config']);
    expect(a.ruleIds).toEqual([]);
  });

  test('drops the engine-internal id a hub rule reports for itself', () => {
    // `crowdsecurity/vpatch-git-config` arrives carrying `rule_ids: [340322502]`
    // — an internal id, opaque and unstable across hub updates. It was being
    // listed as though it were a CRS rule, offering an exclusion nobody could
    // evaluate and that would not survive an update. The name is the handle.
    const vpatch = {
      events: [
        {
          meta: [
            { key: 'datasource_type', value: 'appsec' },
            { key: 'rule_name', value: 'crowdsecurity/vpatch-git-config' },
            { key: 'rule_ids', value: '[340322502]' },
            { key: 'target_host', value: 'app.example.com' },
          ],
        },
      ],
    };
    const [a] = parseAppsecAlerts(JSON.stringify([vpatch]), 0)!;
    expect(a.ruleIds).toEqual([]);
    expect(a.ruleNames).toEqual(['crowdsecurity/vpatch-git-config']);
  });

  test('counts several hub rules from one source separately', () => {
    // The row used to hold one name, so a source tripping three vpatch rules
    // could only ever report the first.
    const alert = (name: string) => ({
      source: { value: '1.2.3.4' },
      events: [
        {
          meta: [
            { key: 'rule_name', value: name },
            { key: 'target_fqdn', value: 'app.example.com' },
          ],
        },
      ],
    });
    const rows = parseAppsecAlerts(
      JSON.stringify([alert('crowdsecurity/vpatch-env-access'), alert('crowdsecurity/vpatch-git-config')]),
      0,
    )!;
    const [g] = groupAppsecBySource(rows);
    expect(g.rules.map((r) => r.id).sort()).toEqual([
      'crowdsecurity/vpatch-env-access',
      'crowdsecurity/vpatch-git-config',
    ]);
  });

  describe('ban history', () => {
    /**
     * Why an obvious attacker can show no ban. Taken from a live worker: this
     * address made 396 requests probing for credentials files, and the matches
     * table showed it unblocked — because CrowdSec had banned it three times
     * that morning and every ban had run out by the time anyone looked.
     */
    const BANNED_THEN_EXPIRED = {
      created_at: '2026-08-29T03:23:53Z',
      scenario: 'crowdsecurity/http-probing',
      source: { value: '13.40.36.151' },
      decisions: [
        { id: 1, value: '13.40.36.151', type: 'ban', duration: '-13h51m41s', scenario: 'crowdsecurity/http-probing' },
      ],
    };

    test('a lapsed ban is recognised by its negative duration', () => {
      const history = parseBanHistory(JSON.stringify([BANNED_THEN_EXPIRED]), 0)!;
      expect(history['13.40.36.151']).toEqual({
        at: '2026-08-29T03:23:53Z',
        scenario: 'crowdsecurity/http-probing',
        expired: true,
      });
    });

    test('a live ban is not reported as expired', () => {
      const live = {
        ...BANNED_THEN_EXPIRED,
        decisions: [{ ...BANNED_THEN_EXPIRED.decisions[0], duration: '2h20m52s' }],
      };
      expect(parseBanHistory(JSON.stringify([live]), 0)!['13.40.36.151'].expired).toBe(false);
    });

    test('keeps the most recent ban when an address has several', () => {
      const older = { ...BANNED_THEN_EXPIRED, created_at: '2026-08-28T01:00:00Z' };
      const history = parseBanHistory(JSON.stringify([older, BANNED_THEN_EXPIRED]), 0)!;
      expect(history['13.40.36.151'].at).toBe('2026-08-29T03:23:53Z');
    });

    test('ignores the community blocklist, which is not about this worker', () => {
      // One alert carrying fifteen thousand decisions for addresses that never
      // touched this host would drown the handful that did.
      const capi = {
        created_at: '2026-08-29T19:54:30Z',
        scenario: 'update : +15000/-0 IPs',
        decisions: Array.from({ length: 15000 }, (_, i) => ({
          id: i, value: `10.0.${Math.floor(i / 256)}.${i % 256}`, type: 'ban', duration: '163h', scenario: 'http:scan',
        })),
      };
      expect(parseBanHistory(JSON.stringify([capi]), 0)).toEqual({});
    });

    test('no answer stays distinct from no history', () => {
      expect(parseBanHistory('', 1)).toBeNull();
      expect(parseBanHistory('not json', 0)).toBeNull();
      expect(parseBanHistory('null', 0)).toEqual({});
    });
  });

  test('no answer stays distinct from no alerts', () => {
    expect(parseAppsecAlerts('', 1)).toBeNull();
    expect(parseAppsecAlerts('not json', 0)).toBeNull();
    expect(parseAppsecAlerts('null', 0)).toEqual([]);
  });

  describe('grouped by source, with counts', () => {
    /** n copies of one alert, as a source hammering the same broken endpoint. */
    const repeated = (n: number, alert: unknown = SCORED_ALERT) =>
      parseAppsecAlerts(JSON.stringify(Array.from({ length: n }, () => alert)), 0)!;

    test('counts how often each rule fired, which is what names the culprit', () => {
      const [g] = groupAppsecBySource(repeated(9));
      expect(g.requests).toBe(9);
      expect(g.rules.find((r) => r.id === 930100)?.count).toBe(9);
    });

    test('puts the loudest rule first', () => {
      // The whole point of the ordering: the operator should not have to scan
      // for the culprit, it should be the first row.
      const traversalOnly = { ...SCORED_ALERT, events: [SCORED_ALERT.events[1]] }; // 930100
      const gateOnly = { ...SCORED_ALERT, events: [SCORED_ALERT.events[2]] };      // 949110
      const [g] = groupAppsecBySource([...repeated(5, traversalOnly), ...repeated(1, gateOnly)]);
      expect(g.rules.map((r) => [r.id, r.count])).toEqual([
        [930100, 5],
        [949110, 1],
      ]);
    });

    test('dates each rule, because a count with no age is not a judgement', () => {
      // These alerts are history and a group routinely spans a day. A rule that
      // fired five times this morning and one that fired five times last week
      // are the same row without a date, and only one of them is worth giving
      // up protection for.
      const at = (created_at: string, event: unknown) => ({
        ...SCORED_ALERT,
        created_at,
        events: [event],
      });
      const traversal = SCORED_ALERT.events[1]; // 930100
      const gate = SCORED_ALERT.events[2]; // 949110

      const [g] = groupAppsecBySource(
        parseAppsecAlerts(
          JSON.stringify([
            at('2026-08-30T06:37:19Z', traversal),
            at('2026-08-30T09:12:44Z', traversal),
            at('2026-08-24T01:02:03Z', gate),
          ]),
          0,
        )!,
      );

      const seen = (id: number) => {
        const rule = g.rules.find((r) => r.id === id)!;
        return [rule.firstSeen, rule.lastSeen];
      };
      // The span, not just the latest: a burst and a steady trickle are
      // different problems and both read as one number.
      expect(seen(930100)).toEqual(['2026-08-30T06:37:19Z', '2026-08-30T09:12:44Z']);
      // One match is its own first and last, not a range of nothing.
      expect(seen(949110)).toEqual(['2026-08-24T01:02:03Z', '2026-08-24T01:02:03Z']);
    });

    test('an alert with no timestamp leaves the rule undated rather than ancient', () => {
      // Defaulting to the epoch would make every dated rule beside it look
      // recent, which is worse than admitting CrowdSec did not say.
      const [g] = groupAppsecBySource(repeated(1));
      expect(g.rules.find((r) => r.id === 930100)?.lastSeen).toBe('');
      expect(g.rules.find((r) => r.id === 930100)?.firstSeen).toBe('');
    });

    test('keeps what each rule matched, so a number becomes a judgement', () => {
      const [g] = groupAppsecBySource(repeated(2));
      expect(g.rules.find((r) => r.id === 930100)?.message).toBe(
        'Path Traversal Attack (/../) or (/.../)',
      );
    });

    test('separates two addresses rather than summing them', () => {
      // A ban is per address. Merging two sources would hide which user is
      // actually being locked out.
      const other = { ...SCORED_ALERT, source: { scope: 'Ip', value: '9.9.9.9', cn: 'US' } };
      const groups = groupAppsecBySource([...repeated(3), ...repeated(1, other)]);
      expect(groups.map((g) => [g.sourceIp, g.requests])).toEqual([
        ['20.166.29.62', 3],
        ['9.9.9.9', 1],
      ]);
    });

    test('a host filter keeps one team from seeing another team traffic', () => {
      const other = {
        ...SCORED_ALERT,
        events: [
          {
            meta: [
              { key: 'rule_name', value: 'native_rule:942100' },
              { key: 'target_fqdn', value: 'someone-else.example.com' },
            ],
          },
        ],
      };
      const groups = groupAppsecBySource(
        [...repeated(1), ...repeated(1, other)],
        ['routecheck.alpha.apps.skoda-api.com'],
      );
      expect(groups).toHaveLength(1);
      expect(groups[0].hosts).toEqual(['routecheck.alpha.apps.skoda-api.com']);
    });

    test('accepts several hostnames, which is what a compose application has', () => {
      // Versity answers on its bare name and on :1443 and :2443, and a compose
      // application's name lives on its containers rather than on
      // `applications.domain`. Filtering on one name would show it a fraction
      // of its own traffic.
      const second = {
        ...SCORED_ALERT,
        events: [
          {
            meta: [
              { key: 'rule_name', value: 'native_rule:942100' },
              { key: 'target_fqdn', value: 'versity.example.com:2443' },
            ],
          },
        ],
      };
      const groups = groupAppsecBySource(
        [...repeated(1), ...repeated(1, second)],
        ['routecheck.alpha.apps.skoda-api.com', 'versity.example.com'],
      );
      expect(groups).toHaveLength(1);
      expect(groups[0].requests).toBe(2);
    });

    test('records which hosts each rule fired against', () => {
      // An exclusion has to name a host, and one source commonly hits several
      // applications. Asking that at the group level left every button hidden.
      const other = {
        ...SCORED_ALERT,
        events: [
          {
            meta: [
              { key: 'rule_name', value: 'native_rule:930100' },
              { key: 'target_fqdn', value: 'other.example.com' },
            ],
          },
        ],
      };
      const [g] = groupAppsecBySource([...repeated(1), ...repeated(1, other)]);
      expect(g.rules.find((r) => r.id === 930100)?.hosts).toEqual([
        'routecheck.alpha.apps.skoda-api.com',
        'other.example.com',
      ]);
      // 949110 only ever fired on the first, so it offers only that one.
      expect(g.rules.find((r) => r.id === 949110)?.hosts).toEqual([
        'routecheck.alpha.apps.skoda-api.com',
      ]);
    });

    test('one application on two ports is one host, not two', () => {
      const ported = {
        ...SCORED_ALERT,
        events: [
          {
            meta: [
              { key: 'rule_name', value: 'native_rule:930100' },
              { key: 'target_fqdn', value: 'routecheck.alpha.apps.skoda-api.com:1443' },
            ],
          },
        ],
      };
      const [g] = groupAppsecBySource([...repeated(1), ...repeated(1, ported)]);
      expect(g.rules.find((r) => r.id === 930100)?.hosts).toEqual([
        'routecheck.alpha.apps.skoda-api.com',
      ]);
    });

    test('a host filter matches when the request came in on a non-443 port', () => {
      // `req.Host` carries the port on entryPoints 1443-4443; a domain never
      // does. Comparing them raw would show an application nothing at all.
      const ported = {
        ...SCORED_ALERT,
        events: [
          {
            meta: [
              { key: 'rule_name', value: 'native_rule:942100' },
              { key: 'target_fqdn', value: 'routecheck.alpha.apps.skoda-api.com:1443' },
            ],
          },
        ],
      };
      const groups = groupAppsecBySource(repeated(1, ported), [
        'routecheck.alpha.apps.skoda-api.com',
      ]);
      expect(groups).toHaveLength(1);
    });

    test('collects a few example paths, not every copy of one URL', () => {
      const [g] = groupAppsecBySource(repeated(40));
      expect(g.paths).toHaveLength(1);
      expect(g.paths[0]).toContain('/etc/passwd');
    });

    test('busiest source first', () => {
      const other = { ...SCORED_ALERT, source: { scope: 'Ip', value: '9.9.9.9' } };
      const groups = groupAppsecBySource([...repeated(1), ...repeated(4, other)]);
      expect(groups[0].sourceIp).toBe('9.9.9.9');
    });
  });

  describe('the one-event-per-rule shape', () => {
    test('is recognised at all, despite carrying no datasource_type', () => {
      // The regression. Filtering on `datasource_type === "appsec"` dropped
      // every alert of this shape, which on a live worker was 350 of 355.
      expect(parseAppsecAlerts(JSON.stringify([SCORED_ALERT]), 0)).toHaveLength(1);
    });

    test('folds nine events for one request into one row', () => {
      const [a] = parseAppsecAlerts(JSON.stringify([SCORED_ALERT]), 0)!;
      expect(a.host).toBe('routecheck.alpha.apps.skoda-api.com');
      expect(a.ruleIds).toEqual([901340, 930100, 949110]);
    });

    test('keeps what each rule is for, which is the whole point of showing it', () => {
      // "930100" is a number to look up. "Path Traversal Attack" is a decision
      // someone can actually make about their own application.
      const [a] = parseAppsecAlerts(JSON.stringify([SCORED_ALERT]), 0)!;
      expect(a.ruleMessages['930100']).toBe('Path Traversal Attack (/../) or (/.../)');
      expect(a.ruleMessages['949110']).toBe('Inbound Anomaly Score Exceeded');
    });

    test('falls back to the alert source for the address', () => {
      const [a] = parseAppsecAlerts(JSON.stringify([SCORED_ALERT]), 0)!;
      expect(a.sourceIp).toBe('20.166.29.62');
    });

    test('carries the country and network from the alert source', () => {
      const [a] = parseAppsecAlerts(JSON.stringify([SCORED_ALERT]), 0)!;
      expect(a.country).toBe('IE');
    });

    test('separates two hosts inside one alert', () => {
      const mixed = {
        ...SCORED_ALERT,
        events: [
          SCORED_ALERT.events[1],
          {
            meta: [
              { key: 'rule_name', value: 'native_rule:942100' },
              { key: 'target_fqdn', value: 'other.example.com' },
            ],
          },
        ],
      };
      const rows = parseAppsecAlerts(JSON.stringify([mixed]), 0)!;
      expect(rows.map((r) => [r.host, r.ruleIds])).toEqual([
        ['routecheck.alpha.apps.skoda-api.com', [930100]],
        ['other.example.com', [942100]],
      ]);
    });
  });
});

describe('recent local WAF history', () => {
  test('bounds the query and retries a partial JSON response', async () => {
    let calls = 0;
    const result = await readRecentAlerts(async (cmd) => {
      expect(cmd).toEqual(['cscli', 'alerts', 'list', '--limit', '200', '-o', 'json']);
      return { stdout: ++calls === 1 ? '[' : JSON.stringify([APPSEC_ALERT]), stderr: '', exitCode: 0 };
    });
    expect(result.rows).toHaveLength(1);
    expect(result.error).toBe('');
    expect(calls).toBe(2);
  });

  test('distinguishes no matches from unreadable history without disclosing output', async () => {
    const read = (stdout: string, exitCode = 0, truncated = false) =>
      readRecentAlerts(async () => ({ stdout, exitCode, truncated, stderr: 'private' }));
    expect((await read('null')).error).toBe('');
    expect((await read('[]')).error).toBe('');
    for (const result of [await read(''), await read('private'), await read('[]', 1), await read('[]', 0, true)]) {
      expect(result.error).toBeTruthy();
      expect(result.error).not.toContain('private');
    }
  });
});

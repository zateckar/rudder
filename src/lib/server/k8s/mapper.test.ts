import { describe, expect, test } from 'bun:test';
import {
  DEFAULT_TAIL_LINES,
  MAX_TAIL_LINES,
  applicationToDeployment,
  containerPortOf,
  containerToPod,
  imageReferenceOrBlank,
  parseDeploymentBody,
  parseTailLines,
  podNameOf,
} from './mapper';
import { serializeExposedPorts } from '../deploy/plan';

describe('parseTailLines', () => {
  test('clamps a count that would otherwise be buffered whole', () => {
    // The reason this exists: the non-follow log path holds the entire response
    // in memory, so `kubectl logs --tail=100000000` was a memory-exhaustion DoS
    // available to any API key holder.
    expect(parseTailLines('100000000')).toBe(MAX_TAIL_LINES);
    expect(parseTailLines(String(MAX_TAIL_LINES + 1))).toBe(MAX_TAIL_LINES);
  });

  test('honours a reasonable count unchanged', () => {
    expect(parseTailLines('10')).toBe(10);
    expect(parseTailLines(String(MAX_TAIL_LINES))).toBe(MAX_TAIL_LINES);
  });

  test('falls back to the default rather than passing NaN to Podman', () => {
    // `tail=NaN` reads as an empty log, which looks like a container that
    // printed nothing — the one outcome worse than an error.
    expect(parseTailLines(null)).toBe(DEFAULT_TAIL_LINES);
    expect(parseTailLines('abc')).toBe(DEFAULT_TAIL_LINES);
    expect(parseTailLines('')).toBe(DEFAULT_TAIL_LINES);
    expect(parseTailLines('0')).toBe(DEFAULT_TAIL_LINES);
    expect(parseTailLines('-5')).toBe(DEFAULT_TAIL_LINES);
  });
});

function deploymentFor(over: Record<string, any> = {}) {
  return applicationToDeployment(
    {
      id: 'app-1',
      name: 'shop',
      type: 'single',
      manifest: JSON.stringify({ image: 'nginx' }),
      environment: null,
      replicas: 1,
      restartPolicy: 'always',
      workerId: 'worker-1',
      domain: 'shop.example.com',
      description: null,
      exposedPorts: null,
      appsecDisabledRules: null,
      createdAt: new Date(0),
      updatedAt: new Date(0),
      ...over,
    },
    'platform',
    [],
  );
}

describe('applicationToDeployment — environment', () => {
  function deploymentWith(environment: string | null) {
    return deploymentFor({ environment });
  }

  const withSecret = JSON.stringify([
    { key: 'LOG_LEVEL', value: 'debug', secret: false },
    { key: 'DB_PASSWORD', value: 'hunter2', secret: true },
  ]);

  test('withholds the value of a secret-flagged variable', () => {
    // /api/applications/[id]/export has always redacted these. This mapper
    // ignored the flag, so `kubectl get deploy -o yaml` handed the plaintext to
    // any team-scoped API key — the values the REST export hides.
    const deployment = deploymentWith(withSecret);
    const env = deployment.spec.template.spec.containers[0].env;

    expect(JSON.stringify(deployment)).not.toContain('hunter2');
    expect(env).toEqual([{ name: 'LOG_LEVEL', value: 'debug' }]);
  });

  test('reports the withheld names so the output is not silently short', () => {
    const deployment = deploymentWith(withSecret);
    expect(deployment.metadata.annotations['rudder.dev/withheld-env']).toBe('DB_PASSWORD');
  });

  test('withholds by omission, never by a placeholder value', () => {
    // This endpoint is half of an apply loop: a `***REDACTED***` string would be
    // read back by parseDeploymentBody on the next `kubectl apply` and stored as
    // though it were the real value, replacing the secret with the marker.
    const deployment = deploymentWith(withSecret);
    expect(JSON.stringify(deployment)).not.toContain('REDACTED');
  });

  test('leaves a plain environment untouched', () => {
    const deployment = deploymentWith(
      JSON.stringify([{ key: 'LOG_LEVEL', value: 'debug', secret: false }]),
    );
    expect(deployment.spec.template.spec.containers[0].env).toEqual([
      { name: 'LOG_LEVEL', value: 'debug' },
    ]);
    expect(deployment.metadata.annotations['rudder.dev/withheld-env']).toBeUndefined();
  });

  test('omits env entirely when every variable is secret', () => {
    const deployment = deploymentWith(
      JSON.stringify([{ key: 'DB_PASSWORD', value: 'hunter2', secret: true }]),
    );
    expect(deployment.spec.template.spec.containers[0].env).toBeUndefined();
    expect(deployment.metadata.annotations['rudder.dev/withheld-env']).toBe('DB_PASSWORD');
  });

  test('tolerates an environment that is absent or unparseable', () => {
    for (const environment of [null, '', 'not json']) {
      const deployment = deploymentWith(environment);
      expect(deployment.spec.template.spec.containers[0].env).toBeUndefined();
    }
  });
});

describe('rudder.dev/expose-ports', () => {
  function bodyWith(annotations: Record<string, string>) {
    return {
      apiVersion: 'apps/v1',
      kind: 'Deployment',
      metadata: { name: 'shop', annotations },
      spec: { replicas: 1, template: { spec: { containers: [{ image: 'nginx' }] }, metadata: {} } },
    };
  }

  test('is read into the application', () => {
    expect(parseDeploymentBody(bodyWith({ 'rudder.dev/expose-ports': '7070, 8080' })).exposedPorts)
      .toEqual([7070, 8080]);
  });

  test('order is preserved, because order is the entryPoint mapping', () => {
    expect(parseDeploymentBody(bodyWith({ 'rudder.dev/expose-ports': '8080,7070' })).exposedPorts)
      .toEqual([8080, 7070]);
  });

  test('absent means undeclared, not empty', () => {
    expect(parseDeploymentBody(bodyWith({})).exposedPorts).toBeNull();
  });

  test('a malformed value is refused — kubectl has no other feedback channel', () => {
    // Ignoring it leaves the user with an application unreachable on a port they
    // believe they configured, and an `apply` that reported success.
    expect(() => parseDeploymentBody(bodyWith({ 'rudder.dev/expose-ports': '80;81' }))).toThrow(
      /expose-ports/,
    );
    expect(() =>
      parseDeploymentBody(bodyWith({ 'rudder.dev/expose-ports': '1,2,3,4,5,6' })),
    ).toThrow(/entryPoints/);
  });

  test('is emitted again, so a get/apply round-trip does not drop it', () => {
    // Without this, `kubectl get deploy -o yaml | kubectl apply -f -` silently
    // takes the extra ports off the air on the next apply.
    const deployment = deploymentFor({ exposedPorts: serializeExposedPorts([7070, 8080]) });
    expect(deployment.metadata.annotations['rudder.dev/expose-ports']).toBe('7070,8080');
    expect(parseDeploymentBody(deployment).exposedPorts).toEqual([7070, 8080]);
  });

  test('an undeclared application emits no annotation to read back', () => {
    expect(deploymentFor().metadata.annotations['rudder.dev/expose-ports']).toBeUndefined();
  });
});

describe('imageReferenceOrBlank', () => {
  test('accepts a bare image reference', () => {
    // The oldest single-container applications stored exactly this as their
    // whole manifest.
    expect(imageReferenceOrBlank('nginx')).toBe('nginx');
    expect(imageReferenceOrBlank('docker.io/library/nginx:1.27')).toBe('docker.io/library/nginx:1.27');
    expect(imageReferenceOrBlank('  nginx:alpine  ')).toBe('nginx:alpine');
  });

  test('refuses to present a compose file as an image name', () => {
    // This is the bug it exists for: the manifest was echoed verbatim into
    // `kubectl get deploy -o yaml`, so a compose file's environment block —
    // API keys, passwords — was readable by anyone with a key for that team.
    const compose = [
      'services:',
      '  app:',
      '    image: ghcr.io/example/app:latest',
      '    environment:',
      '      - API_KEY=super-secret',
    ].join('\n');
    expect(imageReferenceOrBlank(compose)).toBe('');
  });

  test('is blank for anything else that is not one token', () => {
    expect(imageReferenceOrBlank('kind: Deployment')).toBe('');
    expect(imageReferenceOrBlank('nginx latest')).toBe('');
    expect(imageReferenceOrBlank('')).toBe('');
    expect(imageReferenceOrBlank(null)).toBe('');
    expect(imageReferenceOrBlank('a'.repeat(300))).toBe('');
  });
});

describe('containerPortOf', () => {
  test('reports the port inside the container, not the host port', () => {
    // The distinction only started to matter when host ports became allocated:
    // before that a k8s manifest's containerPort was published verbatim and the
    // two numbers were the same.
    expect(containerPortOf('{"80/tcp":[{"hostPort":"31204"}]}', 31204)).toBe(80);
  });

  test('picks the binding that carries the routed host port', () => {
    const ports = '{"9000/tcp":[{"hostPort":"31000"}],"80/tcp":[{"hostPort":"31001"}]}';
    expect(containerPortOf(ports, 31001)).toBe(80);
  });

  test('accepts Podman inspect capitalisation', () => {
    expect(containerPortOf('{"8080/tcp":[{"HostPort":"31500"}]}', 31500)).toBe(8080);
  });

  test('falls back to the host port for rows with no recorded bindings', () => {
    // Everything deployed before bindings were stored. Reporting the host port
    // is what those rows did anyway, so nothing changes for them.
    expect(containerPortOf(null, 31204)).toBe(31204);
    expect(containerPortOf(undefined, 31204)).toBe(31204);
    expect(containerPortOf('', 31204)).toBe(31204);
  });

  test('falls back when the record is unusable', () => {
    expect(containerPortOf('{not json', 31204)).toBe(31204);
    expect(containerPortOf('{}', 31204)).toBe(31204);
    expect(containerPortOf('{"tcp":[{"hostPort":"31204"}]}', 31204)).toBe(31204);
  });

  test('uses the first binding when none matches the routed port', () => {
    expect(containerPortOf('{"80/tcp":[{"hostPort":"31001"}]}', 39999)).toBe(80);
  });

  test('is null when there is nothing to report', () => {
    expect(containerPortOf(null, null)).toBeNull();
  });
});

describe('containerToPod', () => {
  const base = {
    id: 'c1',
    name: 'shop-1a2b3c4d-web-g3',
    containerId: 'abc123',
    image: 'nginx:1.25',
    workerId: 'w1',
    createdAt: new Date('2026-01-01T00:00:00Z'),
    updatedAt: new Date('2026-01-01T00:05:00Z'),
  };

  test('advertises the container port kubectl expects', () => {
    const pod = containerToPod(
      { ...base, status: 'running', ports: '{"80/tcp":[{"hostPort":"31204"}]}', exposedPort: 31204 },
      'shop',
      'platform',
    );
    expect(pod.spec.containers[0].ports).toEqual([{ containerPort: 80, protocol: 'TCP' }]);
  });

  test('omits ports entirely when the container publishes none', () => {
    const pod = containerToPod({ ...base, status: 'running', ports: null, exposedPort: null }, 'shop', 'platform');
    expect(pod.spec.containers[0].ports).toBeUndefined();
  });

  test('reports a retained generation as finished, not unknown', () => {
    // A generation kept for a fast rollback is stopped. Calling that Unknown
    // would make `kubectl get pods` look broken for the whole retention window.
    const pod = containerToPod({ ...base, status: 'stopped', ports: null, exposedPort: null }, 'shop', 'platform');
    expect(pod.status.phase).toBe('Succeeded');
  });

  test('strips the leading slash a discovered container carries', () => {
    const pod = containerToPod({ ...base, name: '/whoami', status: 'running', ports: null, exposedPort: null }, 'shop', 'platform');
    expect(pod.metadata.name).toBe('whoami');
    expect(podNameOf('/whoami')).toBe('whoami');
  });

  test('reports exactly one container, because that is what it is', () => {
    // A Pod object listing several containers would promise a shared network
    // namespace and therefore localhost between them. Rudder runs each
    // container on its own address on a bridge; the mapping stays 1:1 so the
    // status object cannot imply otherwise.
    const pod = containerToPod({ ...base, status: 'running', ports: null, exposedPort: null }, 'shop', 'platform');
    expect(pod.spec.containers).toHaveLength(1);
    expect(pod.status.containerStatuses).toHaveLength(1);
    expect(pod.spec.containers[0].name).toBe(pod.metadata.name);
  });
});

describe('parseDeploymentBody — name and domain types', () => {
  const body = (metadata: Record<string, unknown>) => ({
    metadata,
    spec: { template: { spec: { containers: [{ image: 'nginx:1.25' }] } } },
  });

  test('refuses a metadata.name that is not a string instead of coercing it', () => {
    // A regex test turns ['web'] into "web"; the array must not get through.
    expect(() => parseDeploymentBody(body({ name: ['web'] }))).toThrow(/metadata\.name must start/);
    expect(() => parseDeploymentBody(body({ name: { toString: () => 'web' } }))).toThrow(/metadata\.name must start/);
    expect(parseDeploymentBody(body({ name: 'web' })).name).toBe('web');
  });

  test('refuses a non-string rudder.dev/domain with a validation error, not a crash', () => {
    for (const domain of [['shop.example.com'], 42, { host: 'x' }, true]) {
      expect(() =>
        parseDeploymentBody(body({ name: 'shop', annotations: { 'rudder.dev/domain': domain } })),
      ).toThrow(/rudder\.dev\/domain must be a hostname string/);
    }
  });

  test('refuses a malformed string domain and accepts a plain one', () => {
    expect(() =>
      parseDeploymentBody(body({ name: 'shop', annotations: { 'rudder.dev/domain': 'a`) || Host(`b' } })),
    ).toThrow(/rudder\.dev\/domain: /);
    expect(parseDeploymentBody(body({ name: 'shop', annotations: { 'rudder.dev/domain': 'shop.example.com' } })).domain)
      .toBe('shop.example.com');
  });
});

describe('deployment projections', () => {
  const manifest = JSON.stringify({kind:'Deployment', apiVersion:'apps/v1', metadata: {name:'shop', annotations:{private:'private-value'}},
    spec:{replicas:2, template:{spec:{containers:[
      {name:'web',image:'nginx',env:[{name:'KEY',value:'private-value'}],volumeMounts:[{name:'v',mountPath:'/data'}]},
      {name:'helper',image:'redis',args:['private-value']}],volumes:[{name:'v', emptyDir:{}}]}}}});
  test('retains the declared structure without leaking private content', () => {
    const read = deploymentFor({ type:'k8s', manifest });
    expect(read.spec.template.spec.containers).toHaveLength(2);
    expect(read.spec.template.spec.containers[0]).toMatchObject({name:'web',volumeMounts:[{name:'v',mountPath:'/data'}]});
    expect(JSON.stringify(read)).not.toContain('private-value');
    expect(read.spec.replicas).toBe(2);
  });
  test('counts only active replicas and requires all members', () => {
    const app = {type:'k8s', manifest, name:'shop',id:'shop',replicas:2, createdAt:new Date(), updatedAt:new Date()} as any;
    const row = (id: string, replica: string, state='active') => ({ id, status:'running', state,
      labels:JSON.stringify({'rudder.replica':replica,'rudder.replica.members':'2'}) });
    const read = applicationToDeployment(app,'team',[row('1','1.1'),row('2','1.1'),row('3','1.2'),row('4','1.2','draining'),row('5','1.3','pending')]);
    expect(read.status).toMatchObject({replicas:2, readyReplicas:1});
    const old = applicationToDeployment(app,'team',[row('3','1.2','draining'),{id:'4',status:'stopped',state:'active'}]);
    expect(old.status.readyReplicas).toBe(0);
    expect(old.status.conditions[0].status).toBe('False');
  });
});

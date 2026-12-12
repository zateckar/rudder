import { buildDeploymentPlan } from '../../src/lib/server/deploy/build';

// Run with `bun test/scale-to-zero/fixtures.ts`. This only emits fixture data.
// Use the plans on a disposable worker and publish their ports on bindAddress.
const image = 'localhost/rudder-scale-fixture:local';
const bindAddress = '127.0.0.1';
const readinessPath = '/ready';
const browserPath = '/deep/path?check=resume';

const containerfile = `FROM docker.io/library/busybox:1.37.0
RUN mkdir -p /www/deep && printf 'ready\\n' > /www/ready && printf 'single fixture awake\\n' > /www/deep/path
CMD ["sh", "-ec", "httpd -f -p 8080 -h /www & child=$!; trap 'kill $child; wait $child; exit 0' TERM INT; wait $child"]
`;

function serve(port: number, body: string, requiresDependency = false): string[] {
  const wait = requiresDependency
    ? 'attempt=0; until wget -q -O /dev/null http://dependency:8081/ready; do '
      + 'attempt=$((attempt + 1)); [ "$attempt" -lt 30 ] || exit 1; sleep 1; done; '
    : '';
  return ['sh', '-ec', `${wait}mkdir -p /www/deep; printf 'ready\\n' > /www/ready; `
    + `printf '%s\\n' '${body}' > /www/deep/path; httpd -f -p ${port} -h /www & child=$!; `
    + `trap 'kill $child; wait $child; exit 0' TERM INT; wait $child`];
}

const singleManifest = JSON.stringify({
  image,
  ports: [{ containerPort: '8080', hostPort: '', protocol: 'tcp' }],
});

// Declare web first to prove that the Compose planner orders the dependency
// before its dependents while assigning the primary public hostname to web.
const composeManifest = `services:
  web:
    image: ${image}
    command: ${JSON.stringify(serve(8080, 'compose web awake', true))}
    ports: ["8080"]
    depends_on: [dependency]
  api:
    image: ${image}
    command: ${JSON.stringify(serve(8080, 'compose api awake', true))}
    ports: ["8080"]
    depends_on: [dependency]
  dependency:
    image: ${image}
    command: ${JSON.stringify(serve(8081, 'compose dependency awake'))}
    healthcheck:
      test: [CMD, wget, -q, -O, /dev/null, http://localhost:8081/ready]
      interval: 1s
      timeout: 1s
      retries: 5
`;

function k8sCommand(port: number, body: string, requiresDependency: boolean) {
  const [shell, ...args] = serve(port, body, requiresDependency);
  return { command: [shell], args };
}

const k8sManifest = JSON.stringify({
  apiVersion: 'v1',
  kind: 'Pod',
  metadata: { name: 'scale-fixture-k8s' },
  spec: {
    containers: [
      { name: 'dependency', image, ...k8sCommand(8081, 'k8s dependency awake', false) },
      { name: 'web', image, ...k8sCommand(8080, 'k8s web awake', true), ports: [{ containerPort: 8080 }] },
    ],
  },
});

let nextHostPort = 32100;
const manifests = { single: singleManifest, compose: composeManifest, k8s: k8sManifest };
const fixtures = Object.entries(manifests).map(([type, manifest]) => {
  const appId = `scale-fixture-${type}`;
  return {
    type,
    appId,
    network: appId,
    bindAddress,
    manifest,
    plan: buildDeploymentPlan({ type, manifest }, {
      appId,
      appName: appId,
      baseDomain: 'scale-fixture.test',
      allocatePort: () => nextHostPort++,
      restartPolicy: 'always',
    }),
  };
});

console.log(JSON.stringify({ image, containerfile, readinessPath, browserPath, fixtures }, null, 2));

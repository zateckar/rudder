import type { applications, deployments } from '../../db/schema';
import type { DeploymentConfiguration } from '../lifecycle-cutover';
import { k8sReplicas } from '../kubernetes';

type Application = typeof applications.$inferSelect;
type History = typeof deployments.$inferSelect;

export function deploymentConfiguration(app: Application) {
  const { manifest, environment, volumes, type, replicas, restartPolicy, healthcheck, exposedPorts } = app;
  return { manifest, environment, volumes, type, replicas, restartPolicy, healthcheck, exposedPorts };
}

// Keep access policies, domain, worker assignment and secret-store bindings live.
export function planSnapshot(app: Application, containerCount: number): NonNullable<History['planSnapshot']> {
  const { type, replicas, restartPolicy, healthcheck, exposedPorts } = app;
  return { version: 1, type, containerCount, restartPolicy, healthcheck, exposedPorts,
    replicas: type === 'k8s' ? k8sReplicas(app.manifest!) : replicas };
}

export function historicalConfiguration(source: Pick<History, 'manifest' | 'environment' | 'volumes' | 'planSnapshot'>,
  currentType: Application['type']): DeploymentConfiguration {
  const { manifest, environment, volumes, planSnapshot: saved } = source;
  const base = { manifest, environment, volumes };
  if (!saved) {
    // Pre-snapshot history has no single-container replica count. The retained
    // path can still recover it from membership. A redeploy keeps current limits.
    return currentType === 'k8s' && manifest ? { ...base, replicas: k8sReplicas(manifest) } : base;
  }
  const { type, replicas, restartPolicy, healthcheck, exposedPorts, containerCount } = saved;
  if (saved.version !== 1 || !['single', 'compose', 'k8s'].includes(type) ||
      !Number.isSafeInteger(containerCount) || containerCount < 1 ||
      !Number.isSafeInteger(replicas) || replicas < 1 ||
      (type === 'single' && (replicas > 10 || replicas !== containerCount)) ||
      (type === 'k8s' && (!manifest || k8sReplicas(manifest) !== replicas))) {
    throw new Error('Unsupported or inconsistent deployment snapshot. Check the historical configuration.');
  }
  return { ...base, type, replicas, restartPolicy, healthcheck, exposedPorts };
}

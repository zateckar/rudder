import { k8sReplicas } from './kubernetes';
import { inArray } from 'drizzle-orm';
import { db } from '#lib/db/index.ts';
import { type applications, volumes } from '#lib/db/schema.ts';
import type { EnvVar, PortMapping, VolumeMount } from '#lib/components/form/types.ts';
import { APPSEC_RULES_ERROR, appsecRuleError, parseRuleList, serializeAppsecRules } from './appsec';
import { EXPOSED_PORTS_ERROR, MAX_ROUTES_PER_CONTAINER, parsePortList, serializeExposedPorts } from './deploy/plan';
import { encryptField } from './encryption';
import { imageReferenceError } from './image-reference';
import { InvalidAppOidcConfig, normalizeTokenHeader, parseAppOidcConfig, tokenHeadersError } from './oidc';

type Application = typeof applications.$inferSelect;

/** Keep omitted rows on edit. An explicit [] clears them. */
function rows<T>(field: FormDataEntryValue | null, include: (row: T) => boolean): T[] | undefined {
  if (typeof field !== 'string' || !field) return;
  try { return JSON.parse(field).filter(include); }
  catch { return; }
}

function singleContainer(form: FormData, manifest: string, name: string, gitRepo: string | null) {
  let config;
  try { config = JSON.parse(manifest); }
  catch { config = { image: manifest.trim() }; } // Legacy plain-text image name.

  if (gitRepo) {
    if (!config || typeof config !== 'object' || Array.isArray(config)) config = {};
    config.image = `rudder/${name}:latest`;
  } else {
    const image = typeof config?.image === 'string' ? config.image.trim() : '';
    if (!image) return 'Container image is required';
    const error = imageReferenceError(image);
    if (error) return error;
  }

  const ports = rows<PortMapping>(form.get('ports'), p => p.containerPort.trim() !== '');
  if (ports) config.ports = ports;
  const env = rows<EnvVar>(form.get('envVars'), e => e.key.trim() !== '');
  const mounts = rows<VolumeMount>(form.get('volumeMounts'), v =>
    !!v.volumeId || (!!v.hostPath?.trim() && !!v.containerPath?.trim()));
  return {
    manifest: JSON.stringify(config),
    environment: env && JSON.stringify(env),
    volumes: mounts && JSON.stringify(mounts),
  };
}

function readHealthcheck(field: FormDataEntryValue | null, current?: string | null) {
  if (field === null) return current ?? null;
  if (typeof field !== 'string' || !field) return null;
  try { return JSON.parse(field).test?.trim() ? field : null; }
  catch { return null; }
}

/** Shared create/edit settings. Ownership, quota, and deployment policy stay in the actions. */
export function applicationSettings(
  form: FormData, name: string, type: Application['type'],
  current?: Pick<Application, 'manifest' | 'environment' | 'volumes' | 'replicas' | 'healthcheck'>,
) {
  const value = (key: string) => form.get(key)?.toString() || '';
  // Blank restores the single-route default. An invalid list must never do so.
  const rawPorts = value('exposedPorts').trim();
  const ports = rawPorts ? parsePortList(rawPorts) : null;
  if (rawPorts && ports === null) return EXPOSED_PORTS_ERROR;
  if (ports && ports.length > MAX_ROUTES_PER_CONTAINER) {
    return `Public ports: at most ${MAX_ROUTES_PER_CONTAINER} can be published — a worker has ${MAX_ROUTES_PER_CONTAINER} HTTPS entryPoints.`;
  }
  const rules = parseRuleList(value('appsecDisabledRules'));
  if (!rules) return APPSEC_RULES_ERROR;
  const refusal = appsecRuleError(rules);
  if (refusal) return refusal;

  const gitRepo = value('gitRepo') || null;
  const manifest = value('manifest') || current?.manifest || '';
  const single = type === 'single' ? singleContainer(form, manifest, name, gitRepo) : null;
  if (typeof single === 'string') return single;

  const authType = value('authType') || 'global';
  if (authType !== 'global' && authType !== 'oidc' && authType !== 'none') return 'Invalid authentication type';
  const authConfig = authType === 'oidc' ? value('authConfig') : null;
  // Retain token header choices even while the application is public.
  const oidcIdTokenHeader = normalizeTokenHeader(value('oidcIdTokenHeader'));
  const oidcAccessTokenHeader = normalizeTokenHeader(value('oidcAccessTokenHeader'));
  const headerError = tokenHeadersError(oidcIdTokenHeader, oidcAccessTokenHeader);
  if (headerError) return headerError;
  if (authType === 'oidc') {
    try { parseAppOidcConfig(authConfig); }
    catch (error) {
      if (!(error instanceof InvalidAppOidcConfig)) throw error;
      return error.message;
    }
  }

  const replicas = value('replicas');
  let count = replicas ? Math.max(1, Math.min(10, parseInt(replicas) || 1)) : (current?.replicas ?? 1);
  if (type === 'k8s') {
    try { count = k8sReplicas(manifest); }
    catch (error) { return error instanceof Error ? error.message : 'Invalid Kubernetes manifest'; }
  }
  return {
    description: value('description') || null,
    restartPolicy: (value('restartPolicy') || 'always') as Application['restartPolicy'],
    exposedPorts: serializeExposedPorts(ports),
    appsecDisabledRules: serializeAppsecRules(rules),
    gitRepo,
    gitBranch: value('gitBranch') || null,
    gitDockerfile: value('gitDockerfile') || null,
    manifest: single?.manifest ?? manifest,
    environment: single?.environment ?? current?.environment ?? null,
    volumes: single?.volumes ?? current?.volumes ?? null,
    replicas: count,
    healthcheck: readHealthcheck(form.get('healthcheck'), current?.healthcheck),
    rateLimitAvg: parseInt(value('rateLimitAvg')) || null,
    rateLimitBurst: parseInt(value('rateLimitBurst')) || null,
    authType,
    authConfig: encryptField(authConfig),
    oidcIdTokenHeader,
    oidcAccessTokenHeader,
  } as const;
}

export function referencedVolumeIds(raw: string | null): Set<string> {
  const mounts = rows<VolumeMount>(raw, v => typeof v?.volumeId === 'string' && !!v.volumeId);
  return new Set(mounts?.map(v => v.volumeId));
}

/** Only grandfather existing references when an application has moved between teams. */
export function validVolumeSelection(teamId: string | null, next: string | null, previous: string | null = null) {
  const known = referencedVolumeIds(previous);
  const added = [...referencedVolumeIds(next)].filter(id => !known.has(id));
  if (!added.length) return true;
  const selected = db.select({ teamId: volumes.teamId }).from(volumes).where(inArray(volumes.id, added)).all();
  return selected.length === added.length && selected.every(row => row.teamId === teamId);
}

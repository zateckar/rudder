import { manifestDocuments } from '../kubernetes';

type Document = Record<string, any>;
const object = (value: any): value is Document =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

// JSON Merge Patch replaces arrays wholesale. With a strategic patch only
// support the named Kubernetes lists whose merge key is unambiguous here.
function merge(current: any, patch: any, strategic: boolean, key = ''): any {
  if (strategic && Array.isArray(patch)) {
    if (['command', 'args'].includes(key)) return patch;
    if (!['containers', 'env', 'volumes'].includes(key)) {
      throw new Error(`Strategic merge of ${key} is unsupported. Use JSON merge patch with the complete list.`);
    }
    const result = Array.isArray(current) ? [...current] : [];
    for (const change of patch) {
      if (!object(change) || !change.name || typeof change.name !== 'string') {
        throw new Error(`Strategic merge of ${key} requires named entries.`);
      }
      const i = result.findIndex(row => row.name === change.name);
      if (i < 0) result.push(merge({}, change, true));
      else result[i] = merge(result[i], change, true);
    }
    return result;
  }
  if (!object(patch)) return patch;
  const result = Object.assign(Object.create(null), object(current) ? current : {});
  for (const [field, value] of Object.entries(patch)) {
    if (field.startsWith('$')) throw new Error('Unsupported patch directive.');
    if (value === null) delete result[field];
    else result[field] = merge(result[field], value, strategic, field);
  }
  return result;
}

export function checkDeploymentInput(body: any, namespace: string) {
  if (!object(body)) throw new Error('Expected a Deployment object.');
  if (body.metadata?.namespace !== undefined && body.metadata.namespace !== namespace) {
    throw new Error('Namespace differs from the request path.');
  }
  if (body.metadata?.annotations?.['rudder.dev/projection'] ||
      body.metadata?.annotations?.['rudder.dev/withheld-env']) {
    throw new Error('This is a read-only projection. Patch the desired fields or supply the original Deployment.');
  }
}

export function editedDeployment(
  app: {name: string; type: string; manifest: string | null},
  change: unknown, namespace: string, patchType?: string,
): Document {
  checkDeploymentInput(change, namespace);
  if (app.type !== 'k8s' || !app.manifest) throw new Error('Only a Kubernetes Deployment can be edited here.');
  const docs = manifestDocuments(app.manifest);
  if (docs.length !== 1 || docs[0]?.kind !== 'Deployment') {
    throw new Error('Use the application editor for standalone Pods and multi-document manifests.');
  }
  if (patchType && !['application/json', 'application/merge-patch+json', 'application/strategic-merge-patch+json'].includes(patchType)) {
    throw new Error('Unsupported patch format. Use JSON merge patch or a named strategic merge patch.');
  }
  const body = patchType ? merge(docs[0], change, patchType === 'application/strategic-merge-patch+json') : change;
  if (body.kind !== 'Deployment' || body.metadata?.name !== app.name) {
    throw new Error('The deployment kind and name must match the request.');
  }
  delete body.status;
  delete body.metadata.resourceVersion;
  delete body.metadata.uid;
  return body;
}

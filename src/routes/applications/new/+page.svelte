<script lang="ts">
  import { untrack } from 'svelte';
  import PageHeader from '#lib/components/PageHeader.svelte';
  import { enhance } from '$app/forms';
  import YamlEditor from '#lib/components/YamlEditor.svelte';
  import ContainerFields from '#lib/components/form/ContainerFields.svelte';
  import IngressFields from '#lib/components/form/IngressFields.svelte';
  import AccessFields from '#lib/components/form/AccessFields.svelte';
  import ImageUpdateSettings from '#lib/components/form/ImageUpdateSettings.svelte';
  import ExistingVolumes from '#lib/components/form/ExistingVolumes.svelte';
  import { DEFAULT_IMAGE_UPDATE_INTERVAL_MINUTES } from '#lib/image-update-settings.ts';

  let { data, form } = $props();
  let loading = $state(false);
  let appType = $state('single');
  let manifestContent = $state('');
  let manifestErrors = $state<Array<{ message: string; line: number; column: number }>>([]);
  let appName = $state('');
  let autoUpdateEnabled = $state(false);
  let autoUpdateIntervalMinutes = $state<number | undefined>(DEFAULT_IMAGE_UPDATE_INTERVAL_MINUTES);

  // Replicas (single container only)
  let replicas = $state(1);

  // Auto-selected worker
  let selectedWorker = $derived(data.selectedWorker);
  // Bound to the selects so the existing-volume suggestions can follow them.
  // The recommendation is only the starting value; after that the select owns it.
  let teamId = $state('');
  let workerId = $state(untrack(() => data.selectedWorker?.id ?? ''));
  const previewDomain = $derived.by(() => {
    const domain = data.allWorkers.find(({ worker }) => worker.id === workerId)?.worker.baseDomain;
    return appName && domain ? `${appName}.${domain}` : null;
  });

  const composeExample = `# Host ports are allocated by Rudder — the left-hand number in "80:8080" is
# ignored, so two applications can both want 8080. Traefik does the routing.
services:
  web:
    image: nginx:latest
    ports:
      - "8080"
      - "9090"
    # Which of this service's ports are public, in order: 8080 on :443, 9090 on
    # :1443, same hostname and certificate. Omit the label and only the first
    # published port is served. Ports left out stay reachable from sibling
    # services by name (http://web:9090) but not from outside.
    labels:
      rudder.expose: "8080,9090"
    restart: always
    environment:
      APP_ENV: production
      DATABASE_URL: \${DATABASE_URL}
    volumes:
      - app-data:/var/www/html
      - ./config/nginx.conf:/etc/nginx/nginx.conf:ro
    networks:
      - frontend
    healthcheck:
      test: ["CMD", "curl", "-f", "http://localhost:8080/health"]
      interval: 30s
      timeout: 5s
      retries: 3
    deploy:
      resources:
        limits:
          cpus: "1.0"
          memory: 512M

  # A second service gets its own hostname — web-api.<base> — so it does not
  # need an extra port at all. Reach for rudder.expose when one container
  # serves several things and they have to share a hostname.
  api:
    image: nginx:latest
    ports:
      - "3000"
    restart: always
    networks:
      - frontend

volumes:
  app-data:
    driver: local

networks:
  frontend:
    driver: bridge
`;

  const k8sExample = `apiVersion: apps/v1
kind: Deployment
metadata:
  name: my-app
  labels:
    app: my-app
  annotations:
    # Which container ports are public, in order: 8080 on :443, 9090 on :1443,
    # same hostname and certificate. Omit it and only the first published port
    # is served; the rest stay reachable inside the application's own network.
    # A kubectl apply carrying this annotation overwrites the UI field.
    rudder.dev/expose-ports: "8080,9090"
    # Optional: rudder.dev/worker pins the target worker, rudder.dev/domain
    # sets an explicit hostname instead of <app>.<base>.
spec:
  replicas: 2
  selector:
    matchLabels:
      app: my-app
  template:
    metadata:
      labels:
        app: my-app
    spec:
      containers:
        - name: my-app
          image: nginx:latest
          # Host ports are allocated by Rudder; these are the ports inside the
          # container, and the ones the annotation above names.
          ports:
            - containerPort: 8080
            - containerPort: 9090
          env:
            - name: APP_ENV
              value: production
            - name: DATABASE_URL
              valueFrom:
                secretKeyRef:
                  name: app-secrets
                  key: database-url
          resources:
            requests:
              cpu: 100m
              memory: 128Mi
            limits:
              cpu: "1"
              memory: 512Mi
          volumeMounts:
            - name: cache
              mountPath: /var/cache/nginx
            # A whole volume, not a subPath — Rudder mounts volumes, not single
            # files out of them, so each ConfigMap key lands as a file here.
            - name: config
              mountPath: /etc/nginx/conf.d
              readOnly: true
          livenessProbe:
            httpGet:
              path: /health
              port: 8080
            initialDelaySeconds: 10
            periodSeconds: 30
          readinessProbe:
            httpGet:
              path: /health
              port: 8080
            initialDelaySeconds: 5
            periodSeconds: 10
      volumes:
        # emptyDir, configMap and secret work as written. A hostPath works too,
        # but only under a prefix an operator has allow-listed on the worker.
        # For storage that outlives the container, a persistentVolumeClaim's
        # claimName is a named volume on the worker — an existing one is
        # mounted as it stands, a new one is created empty on first deploy.
        - name: cache
          emptyDir:
            sizeLimit: 64Mi
        - name: config
          configMap:
            name: my-app-config
---
apiVersion: v1
kind: Service
metadata:
  name: my-app
spec:
  type: ClusterIP
  selector:
    app: my-app
  ports:
    - port: 8080
      targetPort: 8080
      protocol: TCP
---
apiVersion: v1
kind: ConfigMap
metadata:
  name: my-app-config
data:
  default.conf: |
    server {
      listen 8080;
      location /health { return 200 "ok"; }
    }
    server {
      listen 9090;
      location / { return 200 "admin"; }
    }
---
apiVersion: v1
kind: Secret
metadata:
  name: app-secrets
type: Opaque
stringData:
  database-url: postgres://user:pass@db:5432/myapp
`;

  let lastLoadedType = $state('');

  $effect(() => {
    if (appType === 'compose' || appType === 'k8s') {
      if (lastLoadedType !== appType) {
        manifestContent = appType === 'compose' ? composeExample.trim() : k8sExample.trim();
        lastLoadedType = appType;
      }
    } else {
      lastLoadedType = '';
    }
  });

  function handleManifestValidate(errors: Array<{ message: string; line: number; column: number }>) {
    manifestErrors = errors;
  }
</script>

<PageHeader title="New Application" />

<div class="form-container">
  <form
    method="POST"
    {@attach enhance(() => {
      loading = true;
      return async ({ update }) => {
        await update();
        loading = false;
      };
    })}
  >
    <!-- ── Basic details ─────────────────────────────────────── -->
    <div class="form-section">
      <h2>Application Details</h2>
      {#if form?.error}<p class="alert-error" role="alert">{form.error}</p>{/if}

      <div class="form-row">
        <div class="form-group">
          <label for="name">Application Name <span class="required">*</span></label>
          <input type="text" id="name" name="name" placeholder="my-app" bind:value={appName} required />
        </div>

        <div class="form-group">
          <label for="type">Type <span class="required">*</span></label>
          <select id="type" name="type" bind:value={appType}>
            <option value="single">Single Container</option>
            <option value="compose">Docker Compose</option>
            <option value="k8s">Kubernetes Manifest</option>
          </select>
        </div>
      </div>

      {#if appType === 'single'}
        <div class="form-row">
          <div class="form-group">
            <label for="replicas">Replicas</label>
            <input type="number" id="replicas" name="replicas" bind:value={replicas} min="1" max="10" />
            <p class="help-text">Number of container instances. Traefik load-balances across all replicas.</p>
          </div>
          <div class="form-group"></div>
        </div>
      {/if}

      <div class="form-group">
        <label for="description">Description</label>
        <input type="text" id="description" name="description" placeholder="Brief description of this application" />
      </div>

      <div class="form-row">
        <div class="form-group">
          <label for="teamId">Team <span class="required">*</span></label>
          <select id="teamId" name="teamId" required bind:value={teamId}>
            <option value="">Select a team…</option>
            {#each data.teams as team}
              <option value={team.id}>{team.name}</option>
            {/each}
          </select>
        </div>

        <div class="form-group">
          <label for="workerId">Worker</label>
          {#if data.noWorkersAvailable}
            <div class="no-worker-banner">
              <p class="no-worker-title">No workers with sufficient resources</p>
              <p class="no-worker-hint">All workers are above 85% utilization or offline. Contact an admin to add capacity.</p>
            </div>
          {:else}
            <select id="workerId" name="workerId" class="worker-select" bind:value={workerId}>
              {#each data.allWorkers as w}
                <option value={w.worker.id}>
                  {w.worker.name} — {w.worker.baseDomain}
                  {w.worker.id === selectedWorker?.id ? ' (recommended)' : ''}
                </option>
              {/each}
            </select>
          {/if}
        </div>
      </div>

      {#if previewDomain}
        <div class="domain-preview">
          <span class="domain-label">URL:</span>
          <code class="domain-value">https://{previewDomain}</code>
        </div>
      {/if}
    </div>

    <ContainerFields active={appType === 'single'} volumes={data.volumes.filter(volume => volume.teamId === teamId)} />
    {#if appType !== 'single'}
      <!-- Compose / K8s manifest editor -->
      <div class="form-section">
        <h2>Manifest</h2>
        <p class="help-text">
          {#if appType === 'compose'}
            Edit your Docker Compose YAML manifest below.
          {:else}
            Edit your Kubernetes manifest YAML below.
          {/if}
        </p>
        <input type="hidden" name="manifest" value={manifestContent} />
        <YamlEditor bind:value={manifestContent} onValidate={handleManifestValidate} />
        {#if manifestErrors.length > 0}
          <div class="validation-errors">
            {#each manifestErrors as err}
              <div class="validation-error">
                <span class="error-line">Ln {err.line}:{err.column}</span>
                <span class="error-text">{err.message}</span>
              </div>
            {/each}
          </div>
        {/if}
      </div>

      <ExistingVolumes
        {workerId}
        {teamId}
        appType={appType === 'k8s' ? 'k8s' : 'compose'}
        bind:manifest={manifestContent}
      />
    {/if}

    <ImageUpdateSettings
      bind:enabled={autoUpdateEnabled}
      bind:intervalMinutes={autoUpdateIntervalMinutes}
    />

    <IngressFields {appType} domain={previewDomain} />
    <AccessFields />

    <div class="form-actions">
      <a href="/applications" class="btn-secondary btn-lg">Cancel</a>
      <button type="submit" class="btn-primary btn-lg" disabled={loading || data.noWorkersAvailable || !selectedWorker || (appType !== 'single' && manifestErrors.length > 0)}>
        {loading ? 'Creating…' : data.noWorkersAvailable ? 'No Workers Available' : 'Create Application'}
      </button>
    </div>
  </form>
</div>

<style>
  .form-group input::placeholder,
  .form-group select::placeholder {
    color: var(--text-muted);
  }

  .help-text {
    margin-bottom: 8px;
  }

  .error-text {
    color: var(--text-secondary);
  }

  .domain-preview {
    background: var(--accent-subtle);
    border: 1px solid var(--border-default);
    border-radius: var(--radius-sm);
    padding: 12px 16px;
    margin-bottom: 16px;
    display: flex;
    align-items: center;
    gap: 8px;
  }

  .domain-value {
    font-family: var(--font-mono);
    font-size: 14px;
    color: var(--accent-text);
    background: var(--bg-overlay);
    padding: 4px 8px;
    border-radius: var(--radius-sm);
  }

  .worker-select {
    width: 100%;
    padding: 8px 12px;
    border: 1px solid var(--border-default);
    border-radius: var(--radius-sm);
    background: var(--bg-input);
    color: var(--text-primary);
    font-size: 13px;
    cursor: pointer;
  }
  .worker-select:focus { border-color: var(--accent); outline: none; }

  .no-worker-banner {
    background: var(--red-subtle);
    border: 1px solid var(--red);
    border-radius: var(--radius-sm);
    padding: 14px 16px;
  }

  .no-worker-title {
    font-weight: 600;
    font-size: 14px;
    color: var(--red-text);
    margin: 0 0 4px;
  }

  .no-worker-hint {
    font-size: 12px;
    color: var(--red);
    margin: 0;
  }

  @media (max-width: 600px) {
    .form-row {
      grid-template-columns: 1fr;
    }
  }
</style>

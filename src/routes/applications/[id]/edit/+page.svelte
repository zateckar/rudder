<script lang="ts">
  import PageHeader from '#lib/components/PageHeader.svelte';
  import { enhance } from '$app/forms';
  import YamlEditor from '#lib/components/YamlEditor.svelte';
  import ContainerFields from '#lib/components/form/ContainerFields.svelte';
  import IngressFields from '#lib/components/form/IngressFields.svelte';
  import AccessFields from '#lib/components/form/AccessFields.svelte';
  import ImageUpdateSettings from '#lib/components/form/ImageUpdateSettings.svelte';
  import { DEFAULT_IMAGE_UPDATE_INTERVAL_MINUTES } from '#lib/image-update-settings.ts';
  import { DEFAULT_SCALE_TO_ZERO_IDLE_MINUTES, MAX_SCALE_TO_ZERO_IDLE_MINUTES } from '#lib/scale-to-zero-policy.ts';

  let { data, form } = $props();
  let loading = $state(false);

  const app = $derived(data.application);
  let manifestContent = $state('');
  let manifestErrors = $state<Array<{ message: string; line: number; column: number }>>([]);

  // Replicas
  let replicas = $state(1);

  // Blue/green deploy behaviour. Empty health timeout means the built-in
  // default rather than "no timeout".
  let healthTimeoutSeconds = $state<number | ''>('');
  let retainPreviousMinutes = $state(0);
  let autoUpdateEnabled = $state(false);
  let autoUpdateIntervalMinutes = $state<number | undefined>(DEFAULT_IMAGE_UPDATE_INTERVAL_MINUTES);

  $effect(() => {
    if (app) {
      manifestContent = app.type !== 'single' ? (app.manifest ?? '') : '';
      // Replicas
      replicas = app.replicas ?? 1;
      // Deploy behaviour
      healthTimeoutSeconds = app.healthTimeoutSeconds ?? '';
      retainPreviousMinutes = app.retainPreviousMinutes ?? 0;
      autoUpdateEnabled = app.autoUpdateEnabled ?? false;
      autoUpdateIntervalMinutes = app.autoUpdateIntervalMinutes ?? DEFAULT_IMAGE_UPDATE_INTERVAL_MINUTES;
    }
  });

  function handleManifestValidate(errors: Array<{ message: string; line: number; column: number }>) {
    manifestErrors = errors;
  }
</script>

<PageHeader title="Edit Application" back={{ href: `/applications/${app.id}`, label: `Back to ${app.name}` }} />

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
    {#if form?.error}
      <p class="form-error" role="alert">{form.error}</p>
    {/if}
    <!-- ── Basic details ─────────────────────────────────────────────────── -->
    <div class="form-section">
      <h2>Application Details</h2>

      <div class="form-row">
        <div class="form-group">
          <label for="name">Application Name <span class="required">*</span></label>
          <input type="text" id="name" name="name" value={app.name} required />
        </div>
        <div class="form-group">
          <label for="appType">Type</label>
          <input id="appType" type="text" value={app.type} disabled class="disabled-input" />
          <p class="help-text">Application type cannot be changed after creation</p>
        </div>
      </div>

      <div class="form-group">
        <label for="description">Description</label>
        <input type="text" id="description" name="description" value={app.description ?? ''} placeholder="Brief description of this application" />
      </div>

      <div class="form-row">
        <div class="form-group">
          <label for="teamId">Team <span class="required">*</span></label>
          <select id="teamId" name="teamId" required>
            {#each data.teams as team}
              <option value={team.id} selected={team.id === app.teamId}>{team.name}</option>
            {/each}
          </select>
        </div>
        <div class="form-group">
          <label for="workerId">Worker <span class="required">*</span></label>
          <select id="workerId" name="workerId" required>
            {#each data.workers as worker}
              <option value={worker.id} selected={worker.id === app.workerId}>
                {worker.name} ({worker.hostname})
              </option>
            {/each}
          </select>
        </div>
      </div>

      {#if app.type === 'single'}
        <div class="form-row">
          <div class="form-group">
            <label for="replicas">Replicas</label>
            <input type="number" id="replicas" name="replicas" bind:value={replicas} min="1" max="10" />
            <p class="help-text">Number of container instances. Traefik load-balances across all replicas.</p>
          </div>
          <div class="form-group"></div>
        </div>
      {/if}

    </div>

    {#if app.type === 'single'}
      {#key app.id}
        <ContainerFields application={app} manifest={data.parsedManifest} volumes={data.volumes} />
      {/key}
    {:else}
      <!-- Compose / K8s manifest -->
      <div class="form-section">
        <h2>Manifest</h2>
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

      <div class="form-section">
        <h2>Restart Policy</h2>
        <div class="form-group">
          <select name="restartPolicy">
            {#each [['always','Always (recommended)'],['unless-stopped','Unless Stopped'],['on-failure','On Failure'],['no','Never']] as [val, label]}
              <option value={val} selected={val === app.restartPolicy}>{label}</option>
            {/each}
          </select>
        </div>
      </div>
    {/if}

    <ImageUpdateSettings
      bind:enabled={autoUpdateEnabled}
      bind:intervalMinutes={autoUpdateIntervalMinutes}
    />

    <IngressFields appType={app.type} domain={app.domain}
      exposedPorts={data.exposedPorts} appsecDisabledRules={data.appsecDisabledRules} />

    <!-- ── Deploy behaviour (all app types) ───────────────────── -->
    <div class="form-section">
      <h2>Deploy Behaviour</h2>
      <p class="help-text">
        A blue/green deploy creates the new containers alongside the
        running ones and only moves traffic once they are up. These settings control that changeover.
      </p>
      <div class="form-row">
        <div class="form-group">
          <label for="healthTimeoutSeconds">Health timeout (seconds)</label>
          <input
            type="number" id="healthTimeoutSeconds" name="healthTimeoutSeconds"
            bind:value={healthTimeoutSeconds} min="10" max="3600" placeholder="120"
          />
          <p class="help-text">
            How long to wait for the new containers before abandoning the deploy. The previous
            version keeps serving throughout, and stays serving if the wait runs out.
          </p>
        </div>
        <div class="form-group">
          <label for="retainPreviousMinutes">Keep previous version (minutes)</label>
          <input
            type="number" id="retainPreviousMinutes" name="retainPreviousMinutes"
            bind:value={retainPreviousMinutes} min="0" max="1440"
          />
          <p class="help-text">
            Leave the superseded containers stopped but present for this long, so a rollback to that
            version restarts them instead of pulling and recreating. 0 removes them at the end of the
            deploy. They keep holding their host ports while retained.
          </p>
        </div>
      </div>
    </div>

    <div class="form-section">
      <h2>Scale to Zero</h2>
      <p class="help-text" id="scale-to-zero-help">
        Request that this app stop after a period without routed traffic and start on the next request.
        Activation requires a compatible worker.
      </p>
      <input
        type="hidden"
        name="previousScaleToZeroIdleMinutes"
        value={app.scaleToZeroIdleMinutes ?? ''}
      />
      <div class="form-row">
        <div class="form-group">
          <label for="scaleToZeroEnabled">Automatic idle stop</label>
          <select id="scaleToZeroEnabled" name="scaleToZeroEnabled" aria-describedby="scale-to-zero-help">
            <option value="false" selected={app.scaleToZeroIdleMinutes === null}>Off</option>
            <option value="true" selected={app.scaleToZeroIdleMinutes !== null}>On</option>
          </select>
        </div>
        <div class="form-group">
          <label for="scaleToZeroIdleMinutes">Idle timeout (minutes)</label>
          <input
            type="number"
            id="scaleToZeroIdleMinutes"
            name="scaleToZeroIdleMinutes"
            min="1"
            max={MAX_SCALE_TO_ZERO_IDLE_MINUTES}
            step="1"
            value={app.scaleToZeroIdleMinutes ?? DEFAULT_SCALE_TO_ZERO_IDLE_MINUTES}
          />
        </div>
      </div>
      {#if app.scaleToZeroIdleMinutes !== null}
        <p class="help-text"><strong>Pending worker activation.</strong> Your requested timeout has been saved.</p>
      {/if}
    </div>

    {#key app.id}
      <AccessFields application={app} />
    {/key}

    <div class="form-actions">
      <a href="/applications/{app.id}" class="btn-secondary btn-lg">Cancel</a>
      <button type="submit" class="btn-primary btn-lg" disabled={loading || manifestErrors.length > 0} title="Save application changes">
        {loading ? 'Saving…' : 'Save Changes'}
      </button>
    </div>
  </form>
</div>

<style>
  /* Not an input, but has to look like one. The real inputs are styled by the
  shared sheet; this borrows the same values. */
  .disabled-input {
    width: 100%;
    padding: 9px 12px;
    border: 1px solid var(--border-default);
    border-radius: var(--radius-sm);
    font-size: 14px;
    background: var(--bg-input);
    color: var(--text-primary);
    box-sizing: border-box;
  }

  .disabled-input {
    background: var(--bg-overlay);
    color: var(--text-muted);
    cursor: not-allowed;
    opacity: 0.7;
  }

  .help-text {
    margin-bottom: 8px;
  }

  .error-text {
    color: var(--text-secondary);
  }

  .form-error {
    color: var(--text-danger, var(--text-primary));
  }

  @media (max-width: 600px) {
    .form-row {
      grid-template-columns: 1fr;
    }
  }
</style>

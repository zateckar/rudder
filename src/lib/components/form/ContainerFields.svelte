<script lang="ts">
  import { untrack } from 'svelte';
  import EnvVarEditor from '#lib/components/form/EnvVarEditor.svelte';
  import PortMappingEditor from '#lib/components/form/PortMappingEditor.svelte';
  import VolumeMountEditor from '#lib/components/form/VolumeMountEditor.svelte';
  import type { EnvVar, PortMapping, VolumeMount, RegisteredVolume } from './types';
  import type { applications } from '#lib/db/schema.ts';

  interface Props {
    active?: boolean;
    volumes: RegisteredVolume[];
    application?: Pick<typeof applications.$inferSelect, 'gitRepo' | 'gitBranch' | 'gitDockerfile' |
      'environment' | 'volumes' | 'healthcheck' | 'restartPolicy'>;
    manifest?: {
      image?: string; command?: string; workingDir?: string;
      memoryLimit?: string; cpuLimit?: string; ports?: PortMapping[];
    };
  }

  let { active = true, volumes, application, manifest }: Props = $props();
  // Seed the draft once. Switching between formats hides these inputs without losing edits.
  const app = untrack(() => application);
  const pm = untrack(() => manifest);
  function parseJSON<T>(raw: string | null | undefined, fallback: T): T {
    if (!raw) return fallback;
    try { return JSON.parse(raw); } catch { return fallback; }
  }

  let sourceType = $state<'image' | 'git'>(app?.gitRepo ? 'git' : 'image');
  let gitRepo = $state(app?.gitRepo ?? '');
  let gitBranch = $state(app?.gitBranch || 'main');
  let gitDockerfile = $state(app?.gitDockerfile || 'Dockerfile');
  let image = $state(pm?.image ?? '');
  let command = $state(pm?.command ?? '');
  let workingDir = $state(pm?.workingDir ?? '');
  let memoryLimit = $state(pm?.memoryLimit ?? '');
  let cpuLimit = $state(pm?.cpuLimit ?? '');
  let envVars = $state<EnvVar[]>(parseJSON(app?.environment, []) ?? []);
  let ports = $state<PortMapping[]>(pm?.ports?.map(port => ({ ...port })) ?? []);
  let volumeMounts = $state<VolumeMount[]>(parseJSON(app?.volumes, []) ?? []);

  const hc = parseJSON<{
    test?: string; interval?: string; timeout?: string; retries?: number; startPeriod?: string;
  }>(app?.healthcheck, {});
  let hcTestCmd = $state(hc?.test || '');
  let hcInterval = $state(hc?.interval || '30s');
  let hcTimeout = $state(hc?.timeout || '5s');
  let hcRetries = $state(hc?.retries || 3);
  let hcStartPeriod = $state(hc?.startPeriod || '10s');

  let healthcheckJson = $derived(hcTestCmd.trim() ? JSON.stringify({
    test: hcTestCmd.trim(),
    interval: hcInterval.trim() || '30s',
    timeout: hcTimeout.trim() || '5s',
    retries: hcRetries || 3,
    startPeriod: hcStartPeriod.trim() || '10s',
  }) : '');

  // Serialised JSON hidden inputs for single container
  let envJson = $derived(JSON.stringify(envVars));
  let portsJson = $derived(JSON.stringify(ports));
  let volumesJson = $derived(JSON.stringify(volumeMounts));
  let singleManifestJson = $derived(
    JSON.stringify({ image, command, workingDir, memoryLimit, cpuLimit })
  );
</script>

{#if active}
  <div class="form-section">
    <h2>Container Source</h2>

    <div class="source-toggle">
      <button type="button" class={['source-btn', { active: sourceType === 'image' }]} onclick={() => sourceType = 'image'}>Image</button>
      <button type="button" class={['source-btn', { active: sourceType === 'git' }]} onclick={() => sourceType = 'git'}>Git Repository</button>
    </div>

    {#if sourceType === 'image'}
      <div class="form-group">
        <label for="image">Container Image <span class="required">*</span></label>
        <input
          type="text"
          id="image"
          name="image"
          placeholder="nginx:latest"
          bind:value={image}
          required
        />
        <p class="help-text">Docker Hub short names (e.g. nginx), full registry paths, or tagged images</p>
      </div>
    {:else}
      <div class="form-group">
        <label for="gitRepo">Git Repository URL <span class="required">*</span></label>
        <input
          type="text"
          id="gitRepo"
          placeholder="https://github.com/user/repo.git"
          bind:value={gitRepo}
          required
        />
        <p class="help-text">HTTPS URL to a public or accessible Git repository</p>
      </div>
      <div class="form-row">
        <div class="form-group">
          <label for="gitBranch">Branch</label>
          <input type="text" id="gitBranch" placeholder="main" bind:value={gitBranch} />
        </div>
        <div class="form-group">
          <label for="gitDockerfile">Dockerfile Path</label>
          <input type="text" id="gitDockerfile" placeholder="Dockerfile" bind:value={gitDockerfile} />
          <p class="help-text">Path to Dockerfile relative to the repository root</p>
        </div>
      </div>
    {/if}

    <!-- Hidden serialised payload consumed by the server action -->
    <input type="hidden" name="manifest" value={singleManifestJson} />
    <input type="hidden" name="envVars" value={envJson} />
    <input type="hidden" name="ports" value={portsJson} />
    <input type="hidden" name="volumeMounts" value={volumesJson} />
    <input type="hidden" name="healthcheck" value={healthcheckJson} />
    <input type="hidden" name="gitRepo" value={sourceType === 'git' ? gitRepo : ''} />
    <input type="hidden" name="gitBranch" value={sourceType === 'git' ? gitBranch : ''} />
    <input type="hidden" name="gitDockerfile" value={sourceType === 'git' ? gitDockerfile : ''} />
  </div>

  <EnvVarEditor bind:values={envVars} />

  <PortMappingEditor bind:values={ports} />

  <VolumeMountEditor bind:values={volumeMounts} {volumes} />

  <!-- Resources & Advanced -->
  <div class="form-section">
    <h2>Resources & Advanced</h2>
    <div class="form-row">
      <div class="form-group">
        <label for="restartPolicy">Restart Policy</label>
        <select id="restartPolicy" name="restartPolicy">
          {#each [['always','Always (recommended)'],['unless-stopped','Unless Stopped'],['on-failure','On Failure'],['no','Never']] as [val, label]}
            <option value={val} selected={val === (app?.restartPolicy ?? 'always')}>{label}</option>
          {/each}
        </select>
      </div>
      <div class="form-group">
        <label for="workingDir">Working Directory</label>
        <input type="text" id="workingDir" placeholder="/app" bind:value={workingDir} />
      </div>
    </div>
    <div class="form-row">
      <div class="form-group">
        <label for="memoryLimit">Memory Limit</label>
        <input type="text" id="memoryLimit" placeholder="e.g. 512m, 2g" bind:value={memoryLimit} />
      </div>
      <div class="form-group">
        <label for="cpuLimit">CPU Limit (cores)</label>
        <input type="text" id="cpuLimit" placeholder="e.g. 0.5, 2" bind:value={cpuLimit} />
      </div>
    </div>
    <div class="form-group">
      <label for="command">Command Override</label>
      <input type="text" id="command" placeholder="node server.js" bind:value={command} />
      <p class="help-text">Overrides the default CMD of the container image</p>
    </div>
  </div>

  <!-- Health Check -->
  <div class="form-section">
    <h2>Health Check</h2>
    <p class="help-text">Configure a health check command to monitor container health. Leave test command empty to skip.</p>

    <div class="form-group">
      <label for="hcTestCmd">Test Command</label>
      <input type="text" id="hcTestCmd" placeholder="e.g. curl -f http://localhost:80/health" bind:value={hcTestCmd} />
      <p class="help-text">Command to run inside the container. Exit code 0 = healthy.</p>
    </div>

    {#if hcTestCmd.trim()}
      <div class="form-row">
        <div class="form-group">
          <label for="hcInterval">Interval</label>
          <input type="text" id="hcInterval" placeholder="30s" bind:value={hcInterval} />
          <p class="help-text">Time between health checks (e.g. 30s, 1m)</p>
        </div>
        <div class="form-group">
          <label for="hcTimeout">Timeout</label>
          <input type="text" id="hcTimeout" placeholder="5s" bind:value={hcTimeout} />
          <p class="help-text">Max time for command to complete</p>
        </div>
      </div>
      <div class="form-row">
        <div class="form-group">
          <label for="hcRetries">Retries</label>
          <input type="number" id="hcRetries" bind:value={hcRetries} min="1" max="20" />
          <p class="help-text">Consecutive failures before marking unhealthy</p>
        </div>
        <div class="form-group">
          <label for="hcStartPeriod">Start Period</label>
          <input type="text" id="hcStartPeriod" placeholder="10s" bind:value={hcStartPeriod} />
          <p class="help-text">Grace period before health checks start</p>
        </div>
      </div>
    {/if}
  </div>
{/if}

<style>
  .help-text {
    margin-bottom: 8px;
  }

  @media (max-width: 600px) {
    .form-row {
      grid-template-columns: 1fr;
    }
  }
</style>

<script lang="ts">
  import { onMount } from 'svelte';
  import NetworkPolicyEditor from './NetworkPolicyEditor.svelte';
  import NetworkTrafficSources from './NetworkTrafficSources.svelte';
  import { CONTROL_PLANE_ROUTING_REQUIRED, type NetworkPolicyView } from '#lib/network-access.ts';

  type Status = 'unavailable' | 'pending' | 'applied';
  type WorkerView = {
    worker: NetworkPolicyView;
    applications: { id: string; name: string; admin: NetworkPolicyView; team: NetworkPolicyView }[];
    status: Status;
  };
  type AppView = { team: NetworkPolicyView; status: Status; readOnly: boolean };

  let { endpoint }: { endpoint: string } = $props();
  let view = $state<WorkerView | AppView | null>(null);
  let status = $state<Status | null>(null);
  let geographicDataBuiltAt = $state<string | null>(null);
  let geographicDataSource = $state<'db-ip' | 'maxmind' | null>(null);
  let unresolvedDenials = $state<string[]>([]);
  let loading = $state(true);
  let loadVersion = $state(0);
  let message = $state('');
  let selectedAppId = $state('');
  let workerEditor: ReturnType<typeof NetworkPolicyEditor> | undefined = $state();
  let adminEditor: ReturnType<typeof NetworkPolicyEditor> | undefined = $state();
  let teamEditor: ReturnType<typeof NetworkPolicyEditor> | undefined = $state();
  let requestSequence = 0;
  const selectedApp = $derived(view && 'applications' in view
    ? view.applications.find(({ id }) => id === selectedAppId)
    : undefined);

  async function load(refreshStatusOnly = false) {
    const sequence = ++requestSequence;
    loading = true;
    message = '';
    try {
      const response = await fetch(endpoint, { cache: 'no-store' });
      const result = await response.json();
      if (sequence !== requestSequence) return;
      if (!response.ok) throw new Error(result.error || 'Could not load network access rules.');
      if (!refreshStatusOnly) {
        view = result;
        loadVersion++;
      }
      status = result.status;
      geographicDataBuiltAt = result.geographicDataBuiltAt ?? null;
      geographicDataSource = result.geographicDataSource ?? null;
      unresolvedDenials = result.unresolvedGeographicDenials ?? [];
    } catch (error) {
      if (sequence === requestSequence) message = (error as Error).message;
    } finally {
      if (sequence === requestSequence) loading = false;
    }
  }

  function appPolicySaved(appId: string, policy: NetworkPolicyView) {
    if (view && 'applications' in view) {
      const app = view.applications.find(({ id }) => id === appId);
      if (app) app.admin = policy;
    }
    void load(true);
  }

  onMount(() => { void load(); });
</script>

<section>
  <header>
    <h3>Network access</h3>
    <div class="actions">
      {#if view}
        <button type="button" onclick={() => load(true)} disabled={loading}>Refresh status</button>
      {/if}
      <button type="button" onclick={() => load()} disabled={loading}>Reload rules</button>
    </div>
  </header>
  {#if message}<p class="error" role="alert">{message}</p>{/if}
  {#if status}
    <p role="status">
      {status === 'unavailable' ? CONTROL_PLANE_ROUTING_REQUIRED
        : status === 'applied' ? 'Workers acknowledged the current routing configuration.'
        : 'Waiting for workers to acknowledge the current routing configuration.'}
    </p>
  {/if}
  {#if view}
    <p>Worker rules take priority over administrator application rules, then team rules.
      Deny takes priority within each list pair. If no rule applies, access continues through the normal application checks.</p>
    <p>Enter IPv4 or IPv6 addresses and CIDRs, one per line. Rules use the source address seen by Traefik.</p>
    {#if geographicDataBuiltAt}
      <p>
        {#if geographicDataSource === 'db-ip'}<a href="https://db-ip.com">IP Geolocation by DB-IP</a>{:else}MaxMind location data{/if}
        · {geographicDataBuiltAt.slice(0, 10)}
      </p>
    {:else}
      <p>Geographic data is unavailable. Rudder checks for DB-IP City Lite at startup and daily.</p>
    {/if}
    {#if unresolvedDenials.length}
      <p class="error" role="alert">GeoIP data has no ranges for {unresolvedDenials.join(', ')}.
        Affected policies deny all addresses at their scope until you update the location rules.</p>
    {/if}
    {#key loadVersion}
    {#if 'applications' in view}
      <div class="scope">
        <h4>Worker rules</h4>
        <p>Applies to all applications on this worker.</p>
        <NetworkPolicyEditor {endpoint} initial={view.worker}
          bind:this={workerEditor}
          unavailable={status === 'unavailable'} onsaved={() => load(true)} />
      </div>
      <div class="scope">
        <h4>Application rules</h4>
        {#if view.applications.length}
          <label class="app-picker">Application
            <select bind:value={selectedAppId}>
              <option value="">Select an application</option>
              {#each view.applications as app (app.id)}
                <option value={app.id}>{app.name}</option>
              {/each}
            </select>
          </label>
          {#if selectedApp}
            {#key selectedApp.id}
              <h5>Administrator rules</h5>
              {const appId = $derived(selectedApp.id)}
              <NetworkPolicyEditor endpoint={`${endpoint}?application=${encodeURIComponent(appId)}`}
                bind:this={adminEditor}
                initial={selectedApp.admin} unavailable={status === 'unavailable'}
                onsaved={(policy) => appPolicySaved(appId, policy)} />
              <details>
                <summary>View team rules</summary>
                <NetworkPolicyEditor {endpoint} initial={selectedApp.team} readonly />
              </details>
            {/key}
          {/if}
        {:else}
          <p>No applications are assigned to or hosted on this worker.</p>
        {/if}
      </div>
      {#key selectedApp?.id}
        <NetworkTrafficSources endpoint={selectedApp
          ? `${endpoint}/traffic?application=${encodeURIComponent(selectedApp.id)}`
          : `${endpoint}/traffic`}
          scope={selectedApp?.name ?? 'all applications on this worker'}
          onstage={status === 'unavailable' ? undefined
            : (list, range) => (selectedApp ? adminEditor : workerEditor)?.stageRange(list, range) ?? false} />
      {/key}
    {:else}
      <div class="scope">
        <h4>Team rules</h4>
        {#if view.readOnly}<p>Manage administrator rules from the worker’s Network access tab.</p>{/if}
        <NetworkPolicyEditor {endpoint} initial={view.team} readonly={view.readOnly}
          bind:this={teamEditor}
          unavailable={status === 'unavailable'} onsaved={() => load(true)} />
      </div>
      <NetworkTrafficSources endpoint={`${endpoint}/traffic`} scope="this application"
        onstage={view.readOnly || status === 'unavailable' ? undefined
          : (list, range) => teamEditor?.stageRange(list, range) ?? false} />
    {/if}
    {/key}
  {:else if loading}
    <p role="status">Loading network access rules…</p>
  {/if}
</section>

<style>
  section { padding: 14px; margin-bottom: 16px; border: 1px solid var(--border-subtle);
    border-radius: var(--radius-md); background: var(--bg-raised); }
  header { display: flex; align-items: center; justify-content: space-between; gap: 12px; }
  .actions { display: flex; flex-wrap: wrap; gap: 5px; }
  h3, h4 { margin: 0; color: var(--text-primary); font-size: 14px; }
  h5 { margin: 12px 0 6px; color: var(--text-primary); font-size: 13px; }
  p, summary, label { color: var(--text-secondary); font-size: 13px; }
  p { margin: 6px 0; }
  .error { color: var(--red-text, #d64a49); }
  a { color: var(--accent); }
  .scope { border-top: 1px solid var(--border-subtle); margin-top: 12px; padding-top: 12px; }
  details { margin-top: 12px; }
  summary { cursor: pointer; margin-bottom: 6px; }
  .app-picker { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; margin-top: 8px; }
  select, button { background: var(--bg-input); color: var(--text-primary); border: 1px solid var(--border-default);
    padding: 5px 8px; border-radius: var(--radius-sm); font: inherit; font-size: 13px; }
  button { cursor: pointer; }
  button:disabled { opacity: 0.5; cursor: default; }
</style>

<script lang="ts">
  import { onMount, tick } from 'svelte';
  import type { TrafficSourcesView } from '#lib/network-access.ts';

  type List = 'allow' | 'deny';
  let { endpoint, scope, onstage }: {
    endpoint: string;
    scope: string;
    onstage?: (list: List, range: string) => boolean;
  } = $props();
  let view = $state<TrafficSourcesView | null>(null);
  let reading = $state(true);
  let error = $state('');
  let notice = $state('');
  let draft = $state<{ list: List; range: string } | null>(null);
  let rangeInput = $state<HTMLInputElement>();
  let pending: AbortController | undefined;
  const countries = new Intl.DisplayNames([], { type: 'region' });
  const date = new Intl.DateTimeFormat([], { dateStyle: 'medium', timeStyle: 'short' });

  async function load() {
    pending?.abort();
    const controller = new AbortController();
    pending = controller;
    reading = true;
    error = '';
    try {
      const response = await fetch(endpoint, { cache: 'no-store', signal: controller.signal });
      const result = await response.json();
      if (!response.ok) throw new Error(result.error || 'Could not read recent traffic.');
      if (!controller.signal.aborted) view = result;
    } catch (cause) {
      if (!controller.signal.aborted) error = (cause as Error).message;
    } finally {
      if (!controller.signal.aborted) reading = false;
    }
  }

  async function edit(list: List, ip: string) {
    draft = { list, range: ip };
    notice = '';
    await tick();
    rangeInput?.focus();
    rangeInput?.select();
  }

  function stage(event: SubmitEvent) {
    event.preventDefault();
    if (!draft) return;
    const range = draft.range.trim();
    if (!range || /[\s,]/.test(range)) {
      notice = 'Enter one IPv4 or IPv6 address or CIDR.';
      return;
    }
    if (!onstage?.(draft.list, range)) {
      notice = 'The rules editor is busy. Try again when the save completes.';
      return;
    }
    notice = `${range} is in the ${draft.list} draft. Save rules to apply.`;
    draft = null;
  }

  onMount(() => {
    void load();
    return () => pending?.abort();
  });
</script>

<div class="traffic">
  <div class="traffic-header">
    <h4>Recent traffic sources</h4>
    <button type="button" onclick={load} disabled={reading}>Refresh traffic</button>
  </div>
  <p>Source IPs from the current Traefik access log sample. Dates show first and last observations in that sample.</p>
  {#if error}<p class="error" role="alert">{error}</p>{/if}
  {#if reading}<p role="status">Reading recent traffic…</p>{/if}
  {#if view}
    {#if view.geoIp.dbIp}<p><a href="https://db-ip.com">IP Geolocation by DB-IP</a></p>{/if}
    {#if view.unavailableWorkers}
      <p role="status">{view.workersSampled ? 'Partial results. ' : ''}Could not read the access log from
        {view.unavailableWorkers === 1 ? 'one worker' : `${view.unavailableWorkers} workers`}.</p>
    {/if}
    {#if !view.geoIp.country || !view.geoIp.provider}
      <p>Local GeoIP data is unavailable for
        {!view.geoIp.country && !view.geoIp.provider ? 'country and provider' : !view.geoIp.country ? 'country' : 'provider'} lookup.</p>
    {/if}
    {#if view.sources.length}
      {#if onstage}<p>Rules drafted here apply to {scope}.</p>{/if}
      {#if draft && onstage}
        <form onsubmit={stage}>
          <label>
            {draft.list === 'allow' ? 'Allow' : 'Deny'} address or CIDR
            <input bind:this={rangeInput} bind:value={draft.range} spellcheck="false" maxlength="64" required />
          </label>
          <button type="submit">Add to draft</button>
          <button type="button" onclick={() => { draft = null; notice = ''; }}>Cancel</button>
        </form>
      {/if}
      {#if notice}<p role="status">{notice}</p>{/if}
      <div class="table-scroll">
        <table aria-label="Recent traffic sources">
          <thead>
            <tr>
              <th scope="col">IP address</th>
              <th scope="col">Country</th>
              <th scope="col">Network provider</th>
              <th scope="col">First seen</th>
              <th scope="col">Last seen</th>
              <th scope="col">Requests</th>
              {#if onstage}<th scope="col">Draft rule</th>{/if}
            </tr>
          </thead>
          <tbody>
            {#each view.sources as source (source.ip)}
              <tr>
                <th scope="row"><code>{source.ip}</code></th>
                <td>{source.country ? countries.of(source.country) : '—'}</td>
                <td>{source.provider ?? '—'}{#if source.asn}<small>AS{source.asn}</small>{/if}</td>
                <td><time datetime={source.firstSeen}>{date.format(new Date(source.firstSeen))}</time></td>
                <td><time datetime={source.lastSeen}>{date.format(new Date(source.lastSeen))}</time></td>
                <td>{source.requests.toLocaleString()}</td>
                {#if onstage}
                  <td class="rule-actions">
                    <button type="button" aria-label={`Allow ${source.ip}`} onclick={() => edit('allow', source.ip)}>Allow</button>
                    <button type="button" aria-label={`Deny ${source.ip}`} onclick={() => edit('deny', source.ip)}>Deny</button>
                  </td>
                {/if}
              </tr>
            {/each}
          </tbody>
        </table>
      </div>
      {#if view.omitted}<p>{view.omitted.toLocaleString()} older sources in the sample are omitted.</p>{/if}
    {:else if !view.unavailableWorkers}
      <p>{view.workersSampled ? 'No traffic observed in the current sample.' : 'No deployed hostnames to sample.'}</p>
    {/if}
  {/if}
</div>

<style>
  .traffic { border-top: 1px solid var(--border-subtle); margin-top: 16px; padding-top: 12px; }
  .traffic-header { display: flex; justify-content: space-between; align-items: center; gap: 8px; }
  h4 { margin: 0; color: var(--text-primary); font-size: 14px; }
  p { margin: 6px 0; color: var(--text-secondary); font-size: 13px; }
  .error { color: var(--red-text, #d64a49); }
  a { color: var(--accent); }
  .table-scroll { overflow-x: auto; }
  table { width: 100%; border-collapse: collapse; font-size: 13px; }
  th, td { border-bottom: 1px solid var(--border-subtle); text-align: left; padding: 7px; }
  th { color: var(--text-primary); font-weight: 600; }
  td { color: var(--text-secondary); }
  code, time, .rule-actions { white-space: nowrap; }
  small { display: block; color: var(--text-muted); }
  form { display: flex; align-items: end; gap: 6px; flex-wrap: wrap; margin: 8px 0; }
  label { display: grid; gap: 4px; color: var(--text-secondary); font-size: 13px; }
  button, input { padding: 5px 8px; background: var(--bg-input); color: var(--text-primary);
    border: 1px solid var(--border-default); border-radius: var(--radius-sm); font: inherit; font-size: 13px; }
  input { font-family: var(--font-mono); width: min(300px, 70vw); }
  button { cursor: pointer; }
  button:disabled { opacity: 0.5; cursor: default; }
</style>

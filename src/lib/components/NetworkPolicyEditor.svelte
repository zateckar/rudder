<script lang="ts">
  import { untrack } from 'svelte';
  import type { NetworkPolicyView } from '#lib/network-access.ts';

  let { endpoint, initial, readonly = false, unavailable = false, onsaved }: {
    endpoint: string;
    initial: NetworkPolicyView;
    readonly?: boolean;
    unavailable?: boolean;
    onsaved?: (view: NetworkPolicyView) => void;
  } = $props();

  function fields({ policy }: NetworkPolicyView) {
    return {
      allow: policy?.allow.join('\n') ?? '',
      deny: policy?.deny.join('\n') ?? '',
      allowGeo: policy?.allowGeo?.join('\n') ?? '',
      denyGeo: policy?.denyGeo?.join('\n') ?? '',
      denyUnmatched: policy?.denyUnmatched ?? false,
    };
  }

  let saved = $state(untrack(() => initial));
  let draft = $state(untrack(() => fields(initial)));
  let saving = $state(false);
  let message = $state('');
  let failed = $state(false);
  const changed = $derived(JSON.stringify(draft) !== JSON.stringify(fields(saved)));
  const ranges = (text: string) => text.split(/[\s,]+/).filter(Boolean);
  const locations = (text: string) => text.split(/\r?\n/).flatMap((line) =>
    line.includes(':') ? [line.trim()] : ranges(line)).filter(Boolean);

  export function stageRange(list: 'allow' | 'deny', range: string): boolean {
    if (readonly || unavailable || saving) return false;
    if (!ranges(draft[list]).includes(range)) {
      draft[list] = [draft[list].trimEnd(), range].filter(Boolean).join('\n');
    }
    return true;
  }

  async function save(event: SubmitEvent) {
    event.preventDefault();
    if (saving || readonly || !changed) return;
    saving = true;
    failed = false;
    message = '';
    try {
      const response = await fetch(endpoint, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          version: saved.version,
          policy: {
            allow: ranges(draft.allow),
            deny: ranges(draft.deny),
            allowGeo: locations(draft.allowGeo),
            denyGeo: locations(draft.denyGeo),
            denyUnmatched: draft.denyUnmatched,
          },
        }),
      });
      const result = await response.json();
      if (!response.ok) throw new Error(result.error || 'Could not save network access rules.');
      saved = result;
      draft = fields(saved);
      message = 'Rules saved.';
      onsaved?.(saved);
    } catch (error) {
      failed = true;
      message = (error as Error).message;
    } finally {
      saving = false;
    }
  }
</script>

<form onsubmit={save}>
  <fieldset disabled={saving || readonly}>
    <div class="ranges">
      <label>Allowed IP addresses or ranges
        <textarea bind:value={draft.allow} rows="4" placeholder="192.0.2.0/24" spellcheck="false"></textarea>
      </label>
      <label>Denied IP addresses or ranges
        <textarea bind:value={draft.deny} rows="4" placeholder="2001:db8::/32" spellcheck="false"></textarea>
      </label>
    </div>
    <div class="locations">
      <p>Use country codes such as CZ, region codes such as US-CA, or names such as US:California.
        Enter one location per line.</p>
      <div class="ranges">
        <label>Allowed countries or regions
          <textarea bind:value={draft.allowGeo} rows="2" placeholder="CZ" spellcheck="false"></textarea>
        </label>
        <label>Denied countries or regions
          <textarea bind:value={draft.denyGeo} rows="2" placeholder="US-CA" spellcheck="false"></textarea>
        </label>
      </div>
    </div>
    <label class="unmatched">
      <input type="checkbox" bind:checked={draft.denyUnmatched} />
      Deny addresses that match no IP or location rule in this policy
    </label>
    {#if !readonly}
      <button type="submit" disabled={!changed || (unavailable &&
        ([draft.allow, draft.deny, draft.allowGeo, draft.denyGeo].some((list) => ranges(list).length > 0)
          || draft.denyUnmatched))}>
        {saving ? 'Saving…' : 'Save rules'}
      </button>
    {/if}
  </fieldset>
  {#if message}
    <p class={{ error: failed }} role={failed ? 'alert' : 'status'}>{message}</p>
  {/if}
</form>

<style>
  fieldset { border: 0; margin: 0; padding: 0; min-width: 0; }
  .ranges { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(100%, 220px), 1fr)); gap: 12px; }
  label { display: grid; gap: 5px; color: var(--text-secondary); font-size: 13px; }
  textarea { box-sizing: border-box; width: 100%; resize: vertical; padding: 8px; background: var(--bg-input);
    border: 1px solid var(--border-default); border-radius: var(--radius-sm);
    color: var(--text-primary); font: 13px var(--font-mono); }
  textarea:disabled { opacity: 0.8; }
  .locations { margin-top: 12px; }
  .locations p { margin-bottom: 6px; }
  .unmatched { display: flex; align-items: center; gap: 7px; margin: 10px 0; }
  button { padding: 5px 10px; border: 1px solid var(--accent); border-radius: var(--radius-sm);
    background: var(--bg-raised); color: var(--accent); font: inherit; cursor: pointer; }
  button:disabled { opacity: 0.5; cursor: default; }
  p { margin: 8px 0 0; color: var(--text-secondary); font-size: 13px; }
  .error { color: var(--red-text, #d64a49); }
</style>

<script lang="ts">
  import { untrack } from 'svelte';
  import type { applications } from '#lib/db/schema.ts';
  import type { parseAppOidcConfig } from '#lib/server/oidc.ts';

  let { application }: {
    application?: Pick<typeof applications.$inferSelect, 'rateLimitAvg' | 'rateLimitBurst' | 'authType' |
      'authConfig' | 'oidcIdTokenHeader' | 'oidcAccessTokenHeader'>;
  } = $props();
  const app = untrack(() => application);
  function initialConfig(): Partial<ReturnType<typeof parseAppOidcConfig>> {
    try { return JSON.parse(app?.authConfig || '{}') ?? {}; }
    catch { return {}; }
  }
  const cfg = initialConfig();
  let rateLimitAvg = $state(app?.rateLimitAvg ?? undefined);
  let rateLimitBurst = $state(app?.rateLimitBurst ?? undefined);
  let authType = $state(app?.authType || 'global');
  let oidcProviderURL = $state(cfg.providerURL || '');
  let oidcClientID = $state(cfg.clientID || '');
  let oidcClientSecret = $state(cfg.clientSecret || '');
  let oidcSessionKey = $state(cfg.sessionEncryptionKey || '');
  let oidcCallbackURL = $state(cfg.callbackURL || '/oidc/callback');
  let oidcAllowedUsers = $state(Array.isArray(cfg.allowedUsers) ? cfg.allowedUsers.join(', ') : '');
  let oidcExcludedURLs = $state(Array.isArray(cfg.excludedURLs) ? cfg.excludedURLs.join(', ') : '');
  let oidcIdTokenHeader = $state(app?.oidcIdTokenHeader ?? '');
  let oidcAccessTokenHeader = $state(app?.oidcAccessTokenHeader ?? '');

  let authConfigJson = $derived(authType === 'oidc' ? JSON.stringify({
    providerURL: oidcProviderURL,
    clientID: oidcClientID,
    clientSecret: oidcClientSecret,
    sessionEncryptionKey: oidcSessionKey,
    callbackURL: oidcCallbackURL || '/oidc/callback',
    allowedUsers: oidcAllowedUsers ? oidcAllowedUsers.split(',').map((s: string) => s.trim()).filter(Boolean) : [],
    excludedURLs: oidcExcludedURLs ? oidcExcludedURLs.split(',').map((s: string) => s.trim()).filter(Boolean) : [],
  }) : '');
</script>

<div class="form-section">
  <h2>Security & Access Control</h2>
  <p class="help-text">Rate limiting and authentication are applied at the Traefik reverse proxy level, before requests reach your application.</p>

  <input type="hidden" name="rateLimitAvg" value={rateLimitAvg} />
  <input type="hidden" name="rateLimitBurst" value={rateLimitBurst} />
  <input type="hidden" name="authType" value={authType} />
  <input type="hidden" name="authConfig" value={authConfigJson} />
  <input type="hidden" name="oidcIdTokenHeader" value={oidcIdTokenHeader} />
  <input type="hidden" name="oidcAccessTokenHeader" value={oidcAccessTokenHeader} />

  <h3 class="subsection-title">Rate Limiting</h3>
  <div class="form-row">
    <div class="form-group">
      <label for="rateLimitAvg">Requests / second (average)</label>
      <input type="number" id="rateLimitAvg" placeholder="e.g. 100 (empty = no limit)" bind:value={rateLimitAvg} min="1" />
      <p class="help-text">Average number of requests per second allowed per client IP</p>
    </div>
    <div class="form-group">
      <label for="rateLimitBurst">Burst size</label>
      <input type="number" id="rateLimitBurst" placeholder="e.g. 200 (default: 2x average)" bind:value={rateLimitBurst} min="1" />
      <p class="help-text">Maximum burst of requests allowed above the average rate</p>
    </div>
  </div>

  <h3 class="subsection-title">Authentication</h3>
  <div class="form-group">
    <label for="authType">Auth Type</label>
    <select id="authType" bind:value={authType}>
      <option value="global">Default (Global OIDC if configured)</option>
      <option value="none">None (public access)</option>
      <option value="oidc">Custom OIDC / OAuth 2.0</option>
    </select>
    <p class="help-text">Require users to authenticate via an identity provider before accessing this application</p>
  </div>

  {#if authType === 'oidc'}
    <div class="oidc-config">
      <div class="form-row">
        <div class="form-group">
          <label for="oidcProviderURL">Provider URL <span class="required">*</span></label>
          <input type="url" id="oidcProviderURL" placeholder="https://accounts.google.com" bind:value={oidcProviderURL} required />
          <p class="help-text">
            The provider's <strong>issuer</strong> URL, not the discovery document — Traefik appends
            <code>/.well-known/openid-configuration</code> itself.
          </p>
        </div>
        <div class="form-group">
          <label for="oidcCallbackURL">Callback Path</label>
          <input type="text" id="oidcCallbackURL" placeholder="/oidc/callback" bind:value={oidcCallbackURL} />
          <p class="help-text">Path on this app's own host. Register it as a redirect URI with your provider.</p>
        </div>
      </div>
      <div class="form-row">
        <div class="form-group">
          <label for="oidcClientID">Client ID <span class="required">*</span></label>
          <input type="text" id="oidcClientID" placeholder="your-client-id" bind:value={oidcClientID} required />
        </div>
        <div class="form-group">
          <label for="oidcClientSecret">Client Secret <span class="required">*</span></label>
          <input type="password" id="oidcClientSecret" placeholder="your-client-secret" bind:value={oidcClientSecret} required />
        </div>
      </div>
      <div class="form-group">
        <label for="oidcSessionKey">Session Encryption Key <span class="required">*</span></label>
        <input type="password" id="oidcSessionKey" placeholder="exactly 32 characters" bind:value={oidcSessionKey} required minlength="32" maxlength="32" />
        <p class="help-text">Used to encrypt session cookies. Must be exactly 32 characters — the Traefik plugin uses it directly as an AES-256 key.</p>
      </div>
      <div class="form-group">
        <label for="oidcAllowedUsers">Allowed Users</label>
        <input type="text" id="oidcAllowedUsers" placeholder="user@company.com, admin@company.com" bind:value={oidcAllowedUsers} />
        <p class="help-text">
          Comma-separated email addresses. Leave empty to allow anyone your identity provider authenticates.
          Whole-domain rules are not available: the plugin compares claims by exact value, so restrict by
          domain at the identity provider instead.
        </p>
      </div>
      <div class="form-group">
        <label for="oidcExcludedURLs">Public Paths (bypass auth)</label>
        <input type="text" id="oidcExcludedURLs" placeholder="/health, /api/public, /metrics" bind:value={oidcExcludedURLs} />
        <p class="help-text">Comma-separated paths that should not require authentication</p>
      </div>
    </div>
  {/if}

  {#if authType === 'global'}
    <h3 class="subsection-title">Token Forwarding</h3>
    <p class="help-text">
      Every signed-in request already arrives with
      <code>X-Forwarded-User</code>, <code>X-Forwarded-Email</code>,
      <code>X-Forwarded-Preferred-Username</code> and <code>X-Forwarded-Groups</code>,
      which is enough for applications that support proxy or trusted-header login.
      Name a header below only if this application verifies the JWT itself or needs the
      access token to call an API — the tokens are a kilobyte or two on every request.
    </p>
    <div class="form-row">
      <div class="form-group">
        <label for="oidcIdTokenHeader">ID Token Header</label>
        <input type="text" id="oidcIdTokenHeader" placeholder="e.g. X-Auth-Request-Id-Token (empty = not sent)" bind:value={oidcIdTokenHeader} />
        <p class="help-text">
          The signed JWT identifying the user. Use <code>Authorization</code> to have it sent as
          <code>Bearer &lt;token&gt;</code> — but not if this application uses that header for its own API tokens.
        </p>
      </div>
      <div class="form-group">
        <label for="oidcAccessTokenHeader">Access Token Header</label>
        <input type="text" id="oidcAccessTokenHeader" placeholder="e.g. X-Auth-Request-Access-Token (empty = not sent)" bind:value={oidcAccessTokenHeader} />
        <p class="help-text">The token for calling APIs on the user's behalf. Sent verbatim, with no scheme prefix.</p>
      </div>
    </div>
    <p class="help-text">
      Verify the JWT against your provider's JWKS — do not trust it unchecked. Every application on this
      worker shares one identity-provider client, so a token minted for one is valid for all of them:
      the <code>aud</code> claim proves the worker, not this application.
    </p>
  {/if}
</div>

<style>
  .help-text {
    margin-bottom: 8px;
  }

  .oidc-config {
    margin-top: 12px;
    padding: 16px;
    background: var(--bg-overlay, rgba(0,0,0,0.15));
    border-radius: var(--radius-sm);
    border: 1px solid var(--border-subtle);
  }

  @media (max-width: 600px) {
    .form-row {
      grid-template-columns: 1fr;
    }
  }
</style>

<script lang="ts">
  let { appType, domain, exposedPorts, appsecDisabledRules }: {
    appType: string;
    domain?: string | null;
    exposedPorts?: number[] | null;
    appsecDisabledRules?: (string | number)[] | null;
  } = $props();
</script>

<!-- ── Public ports (all app types) ───────────────────────── -->
<div class="form-section">
  <h2>Public Ports</h2>
  <p class="help-text">
    Which container ports are reachable from outside. Leave blank and the first published port
    is served on <code>:443</code> — which is what almost every application wants. Name several
    and each takes the next port, on the same hostname and the same certificate.
  </p>

  <div class="form-group">
    <label for="exposedPorts">Ports, in order</label>
    <input
      type="text"
      id="exposedPorts"
      name="exposedPorts"
      placeholder="7070, 8080"
      value={exposedPorts?.join(', ') ?? ''}
    />
    <p class="help-text">
      {#if appType === 'single'}
        Container ports from the <strong>Ports</strong> section above — the left-hand number, not
        the host port.
      {:else if appType === 'compose'}
        Applies to every service. A service that needs a different answer sets a
        <code>rudder.expose: "8080"</code> label of its own, which is the usual case when one
        file defines both a gateway and a UI.
      {:else}
        Applies to every container in the manifest. A <code>kubectl apply</code> carrying
        <code>rudder.dev/expose-ports</code> overwrites whatever is set here.
      {/if}
    </p>
  </div>

  <table class="port-map">
    <thead>
      <tr><th>Position</th><th>Reached at</th></tr>
    </thead>
    <tbody>
      <tr><td>first</td><td><code>https://{domain ?? 'app.example.com'}</code></td></tr>
      <tr><td>second</td><td><code>https://{domain ?? 'app.example.com'}:1443</code></td></tr>
      <tr><td>third</td><td><code>https://{domain ?? 'app.example.com'}:2443</code></td></tr>
      <tr><td>fourth, fifth</td><td><code>:3443</code>, <code>:4443</code></td></tr>
    </tbody>
  </table>

  <p class="help-text">
    The order you write is the mapping, so adding a port later cannot silently move an existing
    one — five ports maximum, because a worker has five HTTPS entryPoints. Ports you leave out
    stay reachable from the worker and from sibling containers, but not from outside.
  </p>
  <p class="help-text">
    <strong>HTTP services only.</strong> Every port terminates TLS and speaks HTTP, so a
    database or a game server published here gets a route that cannot work.
  </p>
  <p class="help-text">
    <strong>Only <code>:443</code> is behind OIDC.</strong> The login flow is an interactive
    browser redirect and the other ports carry machine traffic — an S3 endpoint or an admin API
    cannot follow one. An extra port that needs protecting must do it itself: an API key,
    signature authentication, mTLS. CrowdSec, the security headers and the rate limit apply to
    every port.
  </p>
</div>

<!-- ── Web firewall (all app types) ────────────────────────── -->
<div class="form-section">
  <h2>Web Firewall</h2>
  <p class="help-text">
    CrowdSec inspects every request with the OWASP Core Rule Set. CRS is <em>scored</em>: a
    request collects points from many rules and is reported once the total crosses a threshold,
    so no single rule is usually "the" problem. Nothing is blocked inline — but repeated hits
    become a ban, and <strong>a ban is by source address and applies to every application on the
    worker</strong>. One user's upload can take the whole host off the air for them.
  </p>

  <div class="form-group">
    <label for="appsecDisabledRules">Disabled rules</label>
    <input
      type="text"
      id="appsecDisabledRules"
      name="appsecDisabledRules"
      placeholder="942100, tag:attack-lfi"
      value={appsecDisabledRules?.join(', ') ?? ''}
    />
    <p class="help-text">
      CRS rule numbers, attack-class tags written <code>tag:attack-lfi</code>, CrowdSec rule
      names, or any mix. They apply to this application only, matched on its hostname — on
      every port it serves. Append <code>@</code> and an address or range to narrow one to a
      single source: <code>930100@203.0.113.4</code>, <code>tag:attack-lfi@203.0.113.0/24</code>.
      {#if appType === 'k8s'}
        A <code>kubectl apply</code> carrying
        <code>rudder.dev/appsec-disable-rules</code> overwrites whatever is set here.
      {/if}
    </p>
    <p class="help-text">
      <strong>Prefer a tag when a whole class misfires.</strong> An upload endpoint whose
      signed URLs read as path traversal needs <code>tag:attack-lfi</code> rather than
      <code>930100, 930110, 930120</code> — and it keeps working when CRS adds a fourth rule
      to that class, where a list of numbers would silently stop covering it. Tags every rule
      carries — <code>OWASP_CRS</code>, <code>paranoia-level/1</code>, the
      <code>-multi</code> ones — are refused, for the same reason <code>949110</code> is.
    </p>
    <p class="help-text">
      <strong>Prefer a source when only one caller misfires.</strong> If a partner integration
      or your own office address is the only thing tripping a rule, scoping it to that address
      keeps the rule protecting this application against everyone else — which is almost always
      better than switching it off outright. The Firewall tab offers both as one click each,
      against the addresses that actually tripped something.
    </p>
  </div>

  <p class="help-text">
    <strong>Find the numbers on the worker's CrowdSec tab.</strong> Each alert lists the rules
    that fired against the host and path that triggered them. Do not use the
    <code>rule_name</code> a decision reports — that is the first rule in the chain, usually a
    CRS initialisation rule, and disabling it does nothing.
  </p>
  <p class="help-text">
    <strong><code>949110</code> is refused</strong>, and so are the CRS setup and reporting
    rules. It is not a signature — it is the anomaly-score threshold, and the only CRS rule
    that enforces anything; the rest just add to the score. Excluding it would not narrow the
    ruleset for this application, it would switch CRS off for it. It is also the id CrowdSec
    reports as having fired, which is what makes it the tempting one. List the signatures that
    pushed the score over instead.
  </p>
  <p class="help-text">
    Applying a change restarts CrowdSec on the worker, which takes a few seconds and is picked
    up within a minute. Disable only rules you have confirmed are firing on traffic you
    recognise: every one you list stops protecting this application against everyone.
  </p>
</div>

<style>
  .help-text {
    margin-bottom: 8px;
  }

  /* Compact enough to read as part of the help text rather than as data. */
  .port-map {
    border-collapse: collapse;
    margin: 4px 0 10px;
    font-size: 12px;
    color: var(--text-muted);
  }
  .port-map th {
    text-align: left;
    font-weight: 600;
    font-size: 11px;
    text-transform: uppercase;
    letter-spacing: 0.04em;
    padding: 2px 16px 4px 0;
  }
  .port-map td { padding: 2px 16px 2px 0; }
  .port-map code { font-family: var(--font-mono); font-size: 11px; }
</style>

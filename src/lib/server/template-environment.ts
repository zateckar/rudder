/**
 * An application's environment as a template may hold it: every variable, but
 * no value of one marked secret.
 *
 * Templates copied the environment whole, secrets included, and a shared
 * template is readable and deployable by every user. Application export
 * already redacts secrets for the same reason. Here the value is left empty
 * rather than replaced with a marker, because a template is deployed as it is
 * and a marker would be deployed as the password. Whoever creates an
 * application from the template fills those in.
 *
 * A block that does not parse cannot be redacted per variable, so none of it is
 * kept.
 */
export function templateEnvironment(raw: string | null | undefined): string | null {
  if (!raw) return null;
  try {
    const entries: unknown = JSON.parse(raw);
    if (!Array.isArray(entries)) return null;
    return JSON.stringify(entries.map((entry) => (
      entry && typeof entry === 'object' && (entry as { secret?: unknown }).secret
        ? { ...entry, value: '' }
        : entry
    )));
  } catch {
    return null;
  }
}

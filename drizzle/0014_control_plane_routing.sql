DROP TRIGGER workers_invalidate_routing;
--> statement-breakpoint
ALTER TABLE workers DROP COLUMN routing_mode;
--> statement-breakpoint
ALTER TABLE workers DROP COLUMN oidc_applied_at;
--> statement-breakpoint
CREATE TRIGGER workers_invalidate_routing AFTER UPDATE OF
  base_domain, oidc_enabled, oidc_provider_url, oidc_client_id,
  oidc_client_secret, oidc_encryption_key, oidc_callback_path, network_policy ON workers
BEGIN
  UPDATE workers SET routing_revision = routing_revision + 1, config_applied_hash = NULL
  WHERE id = NEW.id;
END;

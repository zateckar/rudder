ALTER TABLE `applications` ADD `team_network_policy` text;--> statement-breakpoint
ALTER TABLE `applications` ADD `admin_network_policy` text;--> statement-breakpoint
ALTER TABLE `workers` ADD `network_policy` text;
--> statement-breakpoint
DROP TRIGGER applications_invalidate_routing;
--> statement-breakpoint
CREATE TRIGGER applications_invalidate_routing AFTER UPDATE OF
  desired_status, team_id, worker_id, name, description, domain, type,
  deployment_format, manifest, environment, volumes, restart_policy,
  exposed_ports, appsec_disabled_rules, rate_limit_avg, rate_limit_burst,
  auth_type, auth_config, oidc_id_token_header, oidc_access_token_header,
  replicas, git_repo, git_branch, git_dockerfile, healthcheck,
  health_timeout_seconds, retain_previous_minutes, team_network_policy, admin_network_policy ON applications
BEGIN
  UPDATE workers SET routing_revision = routing_revision + 1, config_applied_hash = NULL
  WHERE id IN (OLD.worker_id, NEW.worker_id)
     OR id IN (SELECT worker_id FROM containers WHERE application_id = NEW.id);
END;
--> statement-breakpoint
DROP TRIGGER workers_invalidate_routing;
--> statement-breakpoint
CREATE TRIGGER workers_invalidate_routing AFTER UPDATE OF
  base_domain, routing_mode, oidc_enabled, oidc_provider_url, oidc_client_id,
  oidc_client_secret, oidc_encryption_key, oidc_callback_path, network_policy ON workers
BEGIN
  UPDATE workers SET routing_revision = routing_revision + 1, config_applied_hash = NULL
  WHERE id = NEW.id;
END;

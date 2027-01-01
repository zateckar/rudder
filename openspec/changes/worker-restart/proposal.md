# Optional worker restart

Operators need to finish applying host updates during a planned maintenance window.
Offer a one-run, default-off restart independent of package installation. Warn
that every application on the VM will be interrupted.

1. Validate explicit consent and persist provisioning results before restarting.
2. Skip restart on routing failure or missing boot recovery. Schedule once,
   verify a different Linux boot ID and active services, and report uncertainty.
3. Collect the reboot flag live. Test with simulated SSH, without restarting a host.

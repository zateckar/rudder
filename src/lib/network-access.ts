export interface NetworkPolicy {
  allow: string[];
  deny: string[];
  allowGeo?: string[];
  denyGeo?: string[];
  denyUnmatched: boolean;
}

export const LOCATION_CODE = /^[A-Z]{2}(?:-[A-Z0-9]{1,3})?$/;

export function normalizeLocationSelector(value: string): string | undefined {
  if (value.length > 128) return;
  const text = value.trim().normalize('NFC').toUpperCase();
  if (LOCATION_CODE.test(text)) return text;
  const named = /^([A-Z]{2}): *([^\p{C}\p{Zl}\p{Zp}]{1,120})$/u.exec(text);
  if (named) return `${named[1]}:${named[2].trim().replace(/ +/g, ' ')}`;
}

export function hasGeographicRules(policy: NetworkPolicy | null | undefined): boolean {
  return !!(policy?.allowGeo?.length || policy?.denyGeo?.length);
}

export interface NetworkPolicyView {
  policy: NetworkPolicy | null;
  version: string;
}

export const CONTROL_PLANE_ROUTING_REQUIRED = 'Assign a worker before configuring network access rules.';

export interface TrafficSource {
  ip: string;
  firstSeen: string;
  lastSeen: string;
  requests: number;
  country: string | null;
  provider: string | null;
  asn: number | null;
}

export interface TrafficSourcesView {
  sources: TrafficSource[];
  omitted: number;
  unavailableWorkers: number;
  workersSampled: number;
  geoIp: { country: boolean; provider: boolean; dbIp?: boolean };
}

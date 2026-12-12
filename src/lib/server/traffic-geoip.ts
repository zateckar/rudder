import { stat } from 'node:fs/promises';
import { join } from 'node:path';
import { open, type AsnResponse, type CountryResponse, type Reader } from 'maxmind';
import { resolveDataDir } from './paths';
import { PUBLIC_CITY_DATABASE } from './geoip-policy-data';

/** Load full local readers, replacing them when the database files change. */
function localDatabase<T extends CountryResponse | AsnResponse>(name: string) {
  let cached: { path: string; version: string; reader: Promise<Reader<T> | null> } | undefined;
  return async () => {
    const path = join(resolveDataDir(), 'geoip', name);
    try {
      const info = await stat(path);
      const version = `${info.ino}:${info.size}:${info.mtimeMs}:${info.ctimeMs}`;
      if (cached?.path !== path || cached.version !== version) {
        cached = { path, version, reader: open<T>(path).catch(() => null) };
      }
      return await cached.reader;
    } catch {
      cached = undefined;
      return null;
    }
  };
}

const countryDatabase = localDatabase<CountryResponse>('GeoLite2-Country.mmdb');
const cityDatabase = localDatabase<CountryResponse>('GeoLite2-City.mmdb');
const publicCityDatabase = localDatabase<CountryResponse>(PUBLIC_CITY_DATABASE);
const asnDatabase = localDatabase<AsnResponse>('GeoLite2-ASN.mmdb');

export async function trafficGeoIp() {
  const [countries, networks] = await Promise.all([
    countryDatabase().then(async (reader) => reader ?? await cityDatabase() ?? publicCityDatabase()),
    asnDatabase(),
  ]);
  return {
    available: {
      country: !!countries,
      provider: !!networks,
      ...(countries?.metadata.databaseType === 'DBIP-City-Lite' ? { dbIp: true } : {}),
    },
    lookup(ip: string) {
      const country = countries?.get(ip);
      const network = networks?.get(ip);
      const code = country?.country?.iso_code;
      return {
        country: code && /^[A-Z]{2}$/.test(code) ? code : null,
        provider: network?.autonomous_system_organization ?? null,
        asn: network?.autonomous_system_number ?? null,
      };
    },
  };
}

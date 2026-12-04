/**
 * The 46 workspace locations and the city each one is named after, as the
 * location picker shows them (regions table, migrations 0037 and 0102).
 *
 * A location is a label chosen when a workspace is created. It is NOT a
 * promise that files sit in that city: the API maps the 46 locations onto
 * seven storage areas (apps/api/src/lib/workspace-do/location.ts), and only
 * the nine EU member-state locations carry the EU jurisdiction. London
 * (eu-west-1) and Istanbul (eu-central-1) are in Europe but not in the EU.
 *
 * The apps used to show "EU West", "EU Central" and "Bahrain" for London,
 * Istanbul and Dubai; any display of a location must use these city names
 * so it matches what the person picked.
 */
export const REGION_CITIES: Readonly<Record<string, string>> = {
  'us-east-1': 'New York', 'us-west-1': 'California', 'us-south-1': 'Texas',
  'us-central-1': 'Chicago', 'us-southeast-1': 'Miami', 'us-northwest-1': 'Seattle',
  'ca-east-1': 'Toronto', 'ca-west-1': 'Vancouver', 'mx-central-1': 'Mexico City',
  'eu-west-1': 'London', 'eu-central-2': 'Frankfurt', 'eu-west-2': 'Paris',
  'eu-west-3': 'Amsterdam', 'eu-south-1': 'Madrid', 'eu-south-2': 'Milan',
  'eu-north-1': 'Stockholm', 'eu-east-1': 'Warsaw', 'eu-north-2': 'Helsinki',
  'eu-east-2': 'Bucharest', 'eu-central-1': 'Istanbul',
  'ap-northeast-1': 'Tokyo', 'ap-southeast-1': 'Singapore', 'ap-southeast-2': 'Sydney',
  'ap-south-1': 'Mumbai', 'ap-south-2': 'Chennai', 'ap-northeast-2': 'Seoul',
  'ap-east-1': 'Hong Kong', 'ap-east-2': 'Taipei', 'ap-southeast-3': 'Jakarta',
  'ap-southeast-4': 'Melbourne', 'ap-southeast-5': 'Auckland',
  'sa-east-1': 'Sao Paulo', 'sa-east-2': 'Rio de Janeiro', 'sa-south-1': 'Buenos Aires',
  'sa-west-1': 'Santiago', 'sa-north-1': 'Bogota',
  'me-south-1': 'Dubai', 'me-central-1': 'Riyadh', 'me-west-1': 'Tel Aviv', 'me-east-1': 'Doha',
  'af-south-1': 'Cape Town', 'af-south-2': 'Johannesburg', 'af-west-1': 'Lagos',
  'af-east-1': 'Nairobi', 'af-north-1': 'Cairo', 'af-north-2': 'Casablanca',
};

/** The nine locations whose files are kept in EU data centres. */
export const EU_REGIONS: ReadonlySet<string> = new Set([
  'eu-central-2', 'eu-west-2', 'eu-west-3', 'eu-south-1', 'eu-south-2',
  'eu-north-1', 'eu-east-1', 'eu-north-2', 'eu-east-2',
]);

/** The city a location code is named after, or undefined for an unknown code. */
export function regionCity(code: string): string | undefined {
  // Own keys only: "__proto__" or "toString" must read as unknown, not
  // as something inherited from Object.prototype.
  return Object.prototype.hasOwnProperty.call(REGION_CITIES, code) ? REGION_CITIES[code] : undefined;
}

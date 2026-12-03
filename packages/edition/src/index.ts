/**
 * The only module that knows the edition (editions.md §2). Everything else asks
 * about features. In Server Edition nothing registers, so `has()` is always false.
 */
export const FEATURES = [
  "sso",
  "scim",
  "audit_streams",
  "audit_retention",
  "legal_hold",
  "auditor_role",
] as const;
export type Feature = (typeof FEATURES)[number];

export type FeatureRefusal = "not_in_edition" | "no_licence" | "licence_expired" | "seat_limit";

/** Implemented by the Enterprise licence module when it registers; absent in Server Edition. */
export interface LicenceAuthority {
  covers(feature: Feature): FeatureRefusal | null;
}

let authority: LicenceAuthority | null = null;
const registered = new Set<Feature>();

export function edition(): "community" | "enterprise" {
  return authority ? "enterprise" : "community";
}

export function has(feature: Feature): boolean {
  return why(feature) === null;
}

export function why(feature: Feature): FeatureRefusal | null {
  if (!authority || !registered.has(feature)) return "not_in_edition";
  return authority.covers(feature);
}

/** Called by the server's extension registry when an Enterprise module registers. */
export function registerFeatures(features: readonly Feature[], licence: LicenceAuthority): void {
  authority = licence;
  for (const f of features) registered.add(f);
}

/** For tests of the extension seams. */
export function resetEdition(): void {
  authority = null;
  registered.clear();
}

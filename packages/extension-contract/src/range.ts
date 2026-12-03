/** Just enough semver for `compatibility.registry`: exact versions, `^`, `~`, comparators, `x`, `||`. */
export type Version = [number, number, number];

export function parseVersion(text: string): Version | null {
  const m = /^v?(\d+)\.(\d+)\.(\d+)(?:[-+].*)?$/.exec(text.trim());
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
}

export function compareVersions(a: string, b: string): number {
  const x = parseVersion(a);
  const y = parseVersion(b);
  if (!x || !y) return a < b ? -1 : a > b ? 1 : 0;
  for (let i = 0; i < 3; i++) {
    const d = (x[i] as number) - (y[i] as number);
    if (d !== 0) return d < 0 ? -1 : 1;
  }
  return 0;
}

function partial(text: string): { v: Version; parts: number } | null {
  const m = /^v?(\d+|[xX*])(?:\.(\d+|[xX*]))?(?:\.(\d+|[xX*]))?(?:[-+].*)?$/.exec(text);
  if (!m) return null;
  const nums = [m[1], m[2], m[3]].map((p) => (p === undefined || /[xX*]/.test(p) ? undefined : Number(p)));
  const parts = nums.indexOf(undefined);
  return { v: [nums[0] ?? 0, nums[1] ?? 0, nums[2] ?? 0], parts: parts === -1 ? 3 : parts };
}

function bump(v: Version, index: 0 | 1 | 2): Version {
  const out: Version = [...v];
  out[index] += 1;
  for (let i = index + 1; i < 3; i++) out[i] = 0;
  return out;
}

const cmp = (a: Version, b: Version): number => compareVersions(a.join("."), b.join("."));

function satisfiesComparator(version: Version, token: string): boolean {
  const m = /^(\^|~|>=|<=|>|<|=)?\s*(.+)$/.exec(token);
  const p = m ? partial(m[2] as string) : null;
  if (!m || !p) return false;
  const op = m[1] ?? "=";
  if (p.parts === 0) return true;
  const low = p.v;
  switch (op) {
    case "^": {
      const index = (low[0] > 0 ? 0 : low[1] > 0 ? 1 : 2) as 0 | 1 | 2;
      return (
        cmp(version, low) >= 0 &&
        cmp(version, bump(low, Math.min(index, Math.max(p.parts - 1, 0)) as 0 | 1 | 2)) < 0
      );
    }
    case "~":
      return cmp(version, low) >= 0 && cmp(version, bump(low, p.parts >= 2 ? 1 : 0)) < 0;
    case ">=":
      return cmp(version, low) >= 0;
    case ">":
      return p.parts === 3 ? cmp(version, low) > 0 : cmp(version, bump(low, (p.parts - 1) as 0 | 1)) >= 0;
    case "<":
      return cmp(version, low) < 0;
    case "<=":
      return p.parts === 3 ? cmp(version, low) <= 0 : cmp(version, bump(low, (p.parts - 1) as 0 | 1)) < 0;
    default:
      return p.parts === 3
        ? cmp(version, low) === 0
        : cmp(version, low) >= 0 && cmp(version, bump(low, (p.parts - 1) as 0 | 1)) < 0;
  }
}

/** Whether `version` is in `range`; an unreadable range or version matches nothing. */
export function satisfiesRange(version: string, range: string): boolean {
  const v = parseVersion(version);
  if (!v) return false;
  return range.split("||").some((set) => {
    const text = set.trim().replace(/(>=|<=|>|<|=|\^|~)\s+/g, "$1");
    const tokens = text === "" ? ["*"] : text.split(/\s+/);
    return tokens.every((t) => satisfiesComparator(v, t));
  });
}

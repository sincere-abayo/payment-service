/**
 * Fuzzy comparison between the name a tenant supplied and a wallet's
 * registered holder name. Built for Rwandan MoMo names, where registrations
 * often carry extra given names and word order varies:
 *   "Abayo Sincere"  vs "Sincere Aime Margot ABIREBEYE ABAYO" -> match
 *   "Noel Imanishimwe" vs "Noel IMANISHIMWE"                  -> match
 *   "Jean Uwimana"   vs "Jean UWIMANA"  (typo "Uwimna")       -> match
 *   "Alice Uwase"    vs "Noel IMANISHIMWE"                    -> mismatch
 */

export type NameMatchResult = {
  matches: boolean;
  /** Supplied name tokens that matched a registered token. */
  matchedTokens: number;
  /** Matches needed for the names to be considered the same person. */
  requiredTokens: number;
};

/** Upper-case, strip accents and punctuation, split into words of 2+ letters. */
export function nameTokens(name: string): string[] {
  return name
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .toUpperCase()
    .replace(/[^A-Z\s]/g, ' ')
    .split(/\s+/)
    .filter((token) => token.length >= 2);
}

function editDistance(a: string, b: string): number {
  const previous = Array.from({ length: b.length + 1 }, (_, index) => index);
  for (let i = 1; i <= a.length; i += 1) {
    let diagonal = previous[0];
    previous[0] = i;
    for (let j = 1; j <= b.length; j += 1) {
      const above = previous[j];
      previous[j] = Math.min(
        previous[j] + 1,
        previous[j - 1] + 1,
        diagonal + (a[i - 1] === b[j - 1] ? 0 : 1),
      );
      diagonal = above;
    }
  }
  return previous[b.length];
}

/** Tolerates one typo in words of 4+ letters and two in words of 8+. */
function tokensMatch(supplied: string, registered: string): boolean {
  if (supplied === registered) return true;
  const shorter = Math.min(supplied.length, registered.length);
  const allowed = shorter >= 8 ? 2 : shorter >= 4 ? 1 : 0;
  return allowed > 0 && editDistance(supplied, registered) <= allowed;
}

/**
 * Names match when enough supplied words appear (fuzzily, in any order) in the
 * registered name: both words when two or more were supplied, the single word
 * when only one was. Extra registered names are ignored, since wallets often
 * hold more given names than people type. Each registered word can only be
 * used once, so "Jean Jean" does not match "Jean Uwimana".
 */
export function compareNames(supplied: string, registered: string): NameMatchResult {
  const suppliedTokens = nameTokens(supplied);
  const remaining = nameTokens(registered);
  const requiredTokens = Math.min(2, suppliedTokens.length);
  if (requiredTokens === 0 || remaining.length === 0) {
    // Nothing comparable (e.g. a name with no letters): do not block.
    return { matches: true, matchedTokens: 0, requiredTokens };
  }

  let matchedTokens = 0;
  for (const token of suppliedTokens) {
    const index = remaining.findIndex((candidate) => tokensMatch(token, candidate));
    if (index >= 0) {
      matchedTokens += 1;
      remaining.splice(index, 1);
    }
  }
  return { matches: matchedTokens >= requiredTokens, matchedTokens, requiredTokens };
}

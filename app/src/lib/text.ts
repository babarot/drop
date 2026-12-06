// Limit for titles embedded in toast text. CSS truncation (clamping from the end) would cut
// the verb part (such as "moved") first, so the variable title is cut here
export const ellipsize = (s: string, max = 30) => (s.length > max ? `${s.slice(0, max)}…` : s)

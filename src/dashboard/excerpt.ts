// The last `max` characters of an agent's report or a command's error, for an
// alert. Both put the part the operator needs last (a reviewer's blocker after
// its rebase and validation preamble; git's error after the command line and
// its progress lines), so a head cut kept everything but the reason.
export function alertExcerpt(text: string, max = 400): string {
  const trimmed = text.trim();
  if (trimmed.length <= max) return trimmed;
  const tail = trimmed.slice(-max);
  const wordStart = tail.search(/\s/);
  return "…" + (wordStart >= 0 && wordStart < 40 ? tail.slice(wordStart + 1) : tail);
}

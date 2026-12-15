// Classify only bounded diagnostic output from typed workflows. Unknown is fail-closed.
export function classifyDirectFailure(output:unknown): 'source'|'environment'|'policy'|'unknown' {
  const text=JSON.stringify(output ?? '').slice(0,262144);
  if(/permission denied|policy denied|not authorized|scope.*denied|interlock|lease conflict/i.test(text)) return 'policy';
  if(/CLI is unavailable|toolchain.*(?:unavailable|not found|ambiguous)|Configured toolchain executable not found|Toolchain selection ambiguous|Toolchain discovery directory exceeds|CMake is unavailable|Make is unavailable|ESP-IDF was not found|not recognized as|ENOENT|license.*(?:expired|invalid)|timedOut":true|after timeout/i.test(text)) return 'environment';
  if(/static assertion failed|static_assert|AssertionError|error TS[0-9]+:|error: (?:expected|undeclared|unknown type|invalid|undefined reference)|negative (?:size|array)|size of array [^\r\n]{0,120} is negative|undefined reference/i.test(text)) return 'source';
  return 'unknown';
}

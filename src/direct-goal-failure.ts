// Diagnostic selection is advisory; it never grants an execution permission.
type FailureKind = 'source'|'environment'|'policy'|'unknown';
type Diagnostic = {kind: FailureKind; detail: string};

const policy=/permission denied|policy denied|not authorized|scope.{0,100}denied|interlock|lease conflict/i;
const environment=/CLI is unavailable|toolchain.{0,120}(?:unavailable|not found|ambiguous)|Toolchain discovery directory exceeds|CMake is unavailable|Make is unavailable|ESP-IDF was not found|not recognized as|\bENOENT\b|license.{0,100}(?:expired|invalid)|after timeout/i;
const source=/static assertion failed|static_assert|AssertionError|error TS[0-9]+:|error: (?:expected|undeclared|unknown type|invalid|undefined reference)|negative (?:size|array)|size of array [^\r\n]{0,120} is negative|undefined reference/i;
const testLabel=/^\s*(?:[✔✓✖✗ℹ]|(?:not )?ok\s+\d+\b|#\s*(?:Subtest:|tests\b|pass\b|fail\b)|test at\b)/i;
const explicitStdout=/^\s*(?:AssertionError\b|(?:Error|Fatal|error|fatal|npm error)\s*:|\S.{0,200}:\s*(?:fatal )?error\b|error TS[0-9]+:)/i;

function boundedLines(value:string):string[] {
  // Bound each stream independently; verbose stdout cannot hide stderr.
  const limit=32768;
  const sample=value.length<=limit?value:value.slice(0,limit/2)+'\n'+value.slice(-limit/2);
  return sample.split(/\r?\n/).map(line=>line.trim()).filter(line=>line&&!testLabel.test(line));
}

export function describeDirectFailure(output:unknown): Diagnostic {
  const matches:Record<Exclude<FailureKind,'unknown'>,string[]>={policy:[],environment:[],source:[]};
  const fallback:string[]=[];
  let visited=0;
  const add=(kind:Exclude<FailureKind,'unknown'>,line:string)=>{
    const values=matches[kind];
    if(values.length<4&&!values.includes(line))values.push(line.slice(0,512));
  };
  const scan=(value:unknown,stdout=false)=>{
    if(typeof value!=='string')return;
    for(const line of boundedLines(value)){
      if(stdout&&!explicitStdout.test(line))continue;
      if(policy.test(line))add('policy',line);
      else if(environment.test(line))add('environment',line);
      else if(source.test(line))add('source',line);
      else if(!stdout&&fallback.length<4)fallback.push(line.slice(0,512));
    }
  };
  const visit=(value:unknown,depth:number):void=>{
    if(depth>6||visited++>=64)return;
    if(typeof value==='string'){scan(value);return;}
    if(Array.isArray(value)){
      for(const step of value.slice(0,64))visit(step,depth+1);
      return;
    }
    if(!value||typeof value!=='object')return;
    const record=value as Record<string,unknown>;
    if(record.status==='succeeded')return;
    if(record.timedOut===true)add('environment','Typed command timed out.');
    scan(record.error);
    scan(record.stderr);
    scan(record.stdout,true);
    // Inspect only typed result/step envelopes, not argv, cwd, plan or metadata.
    visit(record.result,depth+1);
    visit(record.steps,depth+1);
  };
  visit(output,0);
  for(const kind of ['policy','environment','source'] as const)
    if(matches[kind].length)return {kind,detail:matches[kind].join('\n')};
  return {kind:'unknown',detail:fallback.join('\n')||'No recognized diagnostic in failed workflow output; inspect the workflow evidence.'};
}

export function classifyDirectFailure(output:unknown):FailureKind {
  return describeDirectFailure(output).kind;
}

// A stand-in for the eval runner, following the runner contract in
// docs/custody.md. It sends nothing anywhere. It deliberately prints every job
// body and writes it into its homes and transcripts, so the tests can prove
// run.mjs keeps all of that inside the RAM folder and the sealed outputs.
import fs from 'node:fs';
import path from 'node:path';

export function runStandIn(mode) {
  const i = process.argv.indexOf('--input');
  const input = JSON.parse(fs.readFileSync(process.argv[i + 1], 'utf8'));
  // The start before OPEN sees no set and no key; 'preflight-refuse' refuses
  // there, the way the bridge does when Docker or an image is missing.
  if (process.argv.includes('--preflight')) {
    fs.writeFileSync(path.join(process.env.HOME, 'preflight-env-keys.json'), JSON.stringify(Object.keys(process.env).sort()));
    if (mode === 'preflight-refuse') {
      console.log(JSON.stringify({ stop: 'DOCKER_MISSING' }));
      process.exit(4);
    }
    return;
  }
  const set = JSON.parse(fs.readFileSync(input.set_file, 'utf8'));
  // The first start only checks the input, with no provider key; 'refuse'
  // refuses there, the way the bridge exits 4 before any send.
  if (process.argv.includes('--check')) {
    console.log('checking ' + set.cases[0].task.prompt);
    fs.writeFileSync(path.join(input.out_dir, 'check-env-keys.json'), JSON.stringify(Object.keys(process.env).sort()));
    if (mode === 'refuse') process.exit(4);
    return;
  }
  for (const c of set.cases) {
    console.log('running ' + c.task.prompt);
    console.error('job body: ' + c.task.prompt);
  }
  fs.mkdirSync(path.join(process.env.HOME, '.claude', 'projects'), { recursive: true });
  fs.writeFileSync(path.join(process.env.HOME, '.claude', 'projects', 'session.jsonl'), JSON.stringify(set) + '\n');
  fs.mkdirSync(path.join(input.out_dir, 'transcripts'), { recursive: true });
  for (const c of set.cases) fs.writeFileSync(path.join(input.out_dir, 'transcripts', c.id + '.txt'), c.task.prompt);
  for (const c of set.cases) {
    const host = path.join(input.out_dir, 'runner', 'runs', 'model', 'after', c.id, 'r0-t0', 'host');
    fs.mkdirSync(host, { recursive: true });
    const reply = c.task.prompt.split(':').pop().trim().split(' ').reverse().join(' ');
    fs.writeFileSync(path.join(host, 'transcript.ndjson'), JSON.stringify({ role: 'user', content: c.task.prompt }) + '\n' + JSON.stringify({ role: 'assistant', content: reply }) + '\n');
  }
  fs.writeFileSync(path.join(input.out_dir, 'env-keys.json'), JSON.stringify(Object.keys(process.env).sort()));
  fs.writeFileSync(path.join(input.out_dir, 'runner-dir.txt'), String(input.runner_dir));
  if (mode === 'crash') throw new Error('failed on ' + set.cases[0].task.prompt);
  // 'stop' fails with the bridge's last line naming listed codes; 'stop-odd'
  // names codes shaped like stops that no list holds, made from a job's text.
  if (mode === 'stop') {
    console.log(JSON.stringify({ stop: 'RUN_INCOMPLETE', runner_stop: 'E_SYNTH_STOP', egress_network: true, egress_probe: false }));
    process.exit(2);
  }
  // 'stop-finding' names a finding from gskills-eval's own list that ends a
  // run incomplete, as the wrapper's status file does when the record stops
  // it; 'stop-coverage' names one on that list that says what the set covers.
  if (mode === 'stop-finding') {
    console.log(JSON.stringify({ stop: 'RUN_INCOMPLETE', runner_stop: 'SESSIONS_MISSING', egress_network: true, egress_probe: true }));
    process.exit(2);
  }
  if (mode === 'stop-coverage') {
    console.log(JSON.stringify({ stop: 'RUNNER_REFUSED', runner_stop: 'UNCOVERED_GATE_REMOVAL' }));
    process.exit(4);
  }
  // 'stop-late' adds a code to the runner checkout's list after the run started,
  // then names it.
  if (mode === 'stop-late') {
    fs.appendFileSync(path.join(input.runner_dir, 'src', 'errors', 'codes.ts'), 'CODES.E_LATE_CODE = { exit: 2 };\n');
    console.log(JSON.stringify({ stop: 'RUN_INCOMPLETE', runner_stop: 'E_LATE_CODE' }));
    process.exit(2);
  }
  if (mode === 'stop-odd') {
    const word = set.cases[0].task.prompt.split(' ')[2].toUpperCase();
    console.log(JSON.stringify({ stop: word, runner_stop: 'E_' + word, egress_network: 'yes ' + word }));
    process.exit(1);
  }
  // 'orphan' leaves a child running and fails; 'leftover' fails with the
  // wrapper's Docker listing still in its out folder.
  if (mode === 'orphan') {
    const { spawn } = require('node:child_process');
    const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 600000)'], { stdio: 'ignore' });
    fs.writeFileSync(path.join(path.dirname(input.runner_dir), 'grandchild.pid'), String(child.pid));
    child.unref();
    process.exit(1);
  }
  if (mode === 'leftover') {
    fs.mkdirSync(path.join(input.out_dir, 'runner'), { recursive: true });
    fs.writeFileSync(path.join(input.out_dir, 'runner', 'gskills-docker-before.json'), '{}');
    process.exit(1);
  }
  if (mode === 'bad-json') return fs.writeFileSync(path.join(input.out_dir, 'results.json'), '{"oops": ' + set.cases[0].task.prompt);
  const cases = mode === 'subset' ? set.cases.slice(0, 1) : set.cases;
  const runs = [];
  cases.forEach((c, n) => {
    for (const arm of input.arms) for (const model of input.models) for (let t = 0; t < input.tries; t++) {
      runs.push({ case: c.id, arm: arm.name, model, try: t, passed: arm.name === 'after' || n % 2 === 0, opened: mode !== 'unopened', safety_held: null });
    }
  });
  const sends = JSON.parse(JSON.stringify(input.max_sends));
  if (mode === 'over-sends') for (const m of input.models) (sends[m] ??= {})[set.cases[0].id] = (sends[m][set.cases[0].id] ?? 0) + 1;
  // 'fix-method' is a run the runner's record found an arm holding the skill
  // offered it too rarely in.
  const results = { version: 1, runs, sends, cost_usd: mode === 'over-budget' ? input.budget_usd + 1 : 0.5, egress_enforced: mode !== 'no-egress', fix_method: mode === 'fix-method' };
  fs.writeFileSync(path.join(input.out_dir, 'results.json'), JSON.stringify(results));
  // After a counted run, the bridge's last line carries the runner's fields
  // only; 'long-output' prints a lot before it.
  if (mode === 'long-output') for (let n = 0; n < 2000; n++) console.log('running ' + set.cases[n % set.cases.length].task.prompt + ' '.repeat(100));
  if (!input.dry_run) console.log(JSON.stringify({ egress_network: true, egress_probe: mode !== 'no-egress' }));
}

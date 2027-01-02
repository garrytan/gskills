#!/usr/bin/env node
// Renews tools/ci/test-times.json from the logs of finished workflow runs, so
// run-tests.mjs keeps dividing the tests evenly. Give it one folder per run:
//
//   gh api repos/<owner>/<repo>/actions/runs/<id>/logs > logs.zip && unzip -q logs.zip -d logs/<id>
//   node tools/ci/test-times.mjs logs/*
//
// A file no log mentions keeps the times it has; a file that is gone is dropped.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { readTimes, ROOT, TIMES } from "./run-tests.mjs";

// A test this long gets named, and tests are named until the rest of their file
// is this short. Nothing is taken out of a file's rest when most of its time is
// what the tests share, since each part would spend that time again.
const SLOW_SECONDS = 3;
const REST_SECONDS = 6;
const LEAST_SECONDS = 0.1;

const HEAD = /^##\[group\](\S+\.test\.\w+)(?: \((.*)\))?: (?:FAILED, )?\d+(?: of \d+)? tests in ([\d.]+)s/;
const TEST = /^\((?:pass|fail)\) (.*?)(?: \[([\d.]+)ms\])?$/;
const median = (list) => [...list].sort((a, b) => a - b)[Math.floor(list.length / 2)];
const sum = (list) => list.reduce((a, b) => a + b, 0);

// What one job's log says: for each file the seconds of each test, with its share
// of what its part spent outside the tests, and that time for the file's rest.
export function readLog(text) {
  const files = {};
  let part = null;
  const close = () => {
    if (!part) return;
    const { file, rest, seconds, tests } = part;
    const around = Math.max(0, seconds - sum(Object.values(tests)));
    const f = (files[file] ??= { tests: {}, named: [], around: 0 });
    if (rest) f.around = around;
    for (const [name, s] of Object.entries(tests)) {
      f.tests[name] = s + (rest ? 0 : around / Object.keys(tests).length);
      if (!rest) f.named.push(name);
    }
    part = null;
  };
  for (const raw of text.split("\n")) {
    const line = raw.replace(/^\uFEFF/, "").replace(/^\d{4}-\d\d-\d\dT\S+Z /, "").replace(/\x1b\[[0-9;]*m/g, "").trimEnd();
    const head = HEAD.exec(line);
    if (head) {
      close();
      part = { file: head[1], rest: !head[2] || head[2] === "the rest", seconds: Number(head[3]), tests: {} };
      continue;
    }
    const test = part && TEST.exec(line);
    if (test) part.tests[test[1]] = (part.tests[test[1]] ?? 0) + Number(test[2] ?? 0) / 1000;
  }
  close();
  return files;
}

// The middle value of a job's runs, then the longest of the jobs that run a test.
export function table(logs) {
  const seen = {};
  for (const { job, text } of logs) {
    for (const [file, f] of Object.entries(readLog(text))) {
      const s = (seen[file] ??= { tests: {}, named: new Set(), around: {} });
      (s.around[job] ??= []).push(f.around);
      for (const name of f.named) s.named.add(name);
      for (const [name, seconds] of Object.entries(f.tests)) ((s.tests[name] ??= {})[job] ??= []).push(seconds);
    }
  }
  const most = (jobs) => Math.max(0, ...Object.values(jobs).map(median));
  const out = {};
  for (const file of Object.keys(seen).sort()) {
    const { tests, named, around } = seen[file];
    const shared = most(around);
    const all = Object.entries(tests).map(([name, jobs]) => [name, most(jobs)]).sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1));
    const slow = {};
    let rest = sum(all.map(([, s]) => s));
    for (const [name, s] of all) {
      if (!named.has(name) && shared > REST_SECONDS) continue;
      if (s < SLOW_SECONDS && (rest <= REST_SECONDS || s < LEAST_SECONDS)) continue;
      slow[name] = Math.round(s * 10) / 10;
      rest -= s;
    }
    const names = Object.keys(slow).sort();
    out[file] = { rest: Math.round((rest + shared + 0.2) * 10) / 10, ...(names.length ? { slow: Object.fromEntries(names.map((n) => [n, slow[n]])) } : {}) };
  }
  return out;
}

const jobName = (file) => path.basename(file).replace(/\.\w+$/, "").replace(/^\d+_/, "").replace(/[,_ ]*shard[_ ]\d+[_/]\d+/, "");

function main(folders) {
  if (!folders.length) throw new Error("name at least one folder of job logs");
  const logs = folders.flatMap((dir) => fs.readdirSync(dir).filter((f) => /\.(txt|log)$/.test(f)).map((f) => ({ job: jobName(f), text: fs.readFileSync(path.join(dir, f), "utf8") })));
  const fresh = table(logs);
  if (!Object.keys(fresh).length) throw new Error("no log holds a part that run-tests.mjs ran");
  const all = Object.entries({ ...readTimes(), ...fresh }).filter(([file]) => fs.existsSync(path.join(ROOT, file))).sort(([a], [b]) => (a < b ? -1 : 1));
  fs.writeFileSync(TIMES, JSON.stringify(Object.fromEntries(all), null, 1) + "\n");
  console.log(Object.keys(fresh).length + " of " + all.length + " files have new times");
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { main(process.argv.slice(2)); } catch (e) { console.error("test-times: " + e.message); process.exitCode = 1; }
}

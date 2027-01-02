import { expect, test } from "bun:test";
import { readLog, table } from "../../tools/ci/test-times.mjs";

const at = "2027-01-02T00:15:50.8529511Z ";
const log = (...parts) => parts.flatMap(([head, ...tests]) => ["##[group]" + head, "bun test v1.4.4", "##[group]" + head.split(/[: ]/)[0] + ":", ...tests, "##[endgroup]"]).map((l) => at + l).join("\n");
const long = (s) => (s * 1000).toFixed(2) + "ms";

test("a test gets the time its part took outside it, and a file's rest keeps its own", () => {
  const files = readLog("\uFEFF" + log(
    ["test/a.test.mjs (slow > one): 1 of 4 tests in 12.0s, done at 12s", "(pass) slow > one [" + long(10) + "]"],
    ["test/a.test.mjs (two and 1 more): FAILED, 2 of 4 tests in 5.0s, done at 9s", "\x1b[31m(fail)\x1b[0m two [" + long(3) + "]", "(pass) three [" + long(1) + "]"],
    ["test/a.test.mjs (the rest): 1 of 4 tests in 7.5s, done at 20s", "(pass) four [" + long(0.5) + "]", "(skip) five"],
  ));
  expect(files).toEqual({ "test/a.test.mjs": { tests: { "slow > one": 12, two: 3.5, three: 1.5, four: 0.5 }, named: ["slow > one", "two", "three"], around: 7 } });
});

test("the table takes the middle of a job's runs and the longest of the jobs", () => {
  const run = (job, seconds) => ({ job, text: log(["test/a.test.mjs: 2 tests in " + seconds + "s, done at 1s", "(pass) one [" + long(seconds - 1) + "]", "(pass) two [" + long(1) + "]"]) });
  expect(table([run("floor", 5), run("floor", 90), run("floor", 7), run("stable", 11)])).toEqual({ "test/a.test.mjs": { rest: 1.2, slow: { one: 10 } } });
});

test("a file whose time is mostly what its tests share isn't divided further", () => {
  const text = log(["test/a.test.mjs (the rest): 2 of 3 tests in 31.0s, done at 31s", "(pass) one [" + long(4) + "]", "(pass) two [" + long(4) + "]"]);
  expect(table([{ job: "stable", text }])).toEqual({ "test/a.test.mjs": { rest: 31.2 } });
});

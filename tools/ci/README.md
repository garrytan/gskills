# How the checks stay under two minutes

Every check of a pull request should be green within two minutes of the push. The times below are from January 2027.

## What a run looks like

About 50 jobs start at once. A machine is ready after 15 seconds, has its programs after 25, and tests for 35 to 60 seconds. The last check ends 95 to 100 seconds after the push. So no job can wait for another one: a second machine would add 15 to 25 seconds.

- **The install tests are divided by time.** [`tools/ci/install-plan.mjs`](install-plan.mjs) gives each of 26 machines tests that take about the same time, longest first. Each machine makes the same choice by itself, from the same files. A test that isn't in the table of times still runs; it counts as an average one.
- **With the oldest GBrain we support, a change skips the slow tests that only repeat others.** See below. Every test runs with GBrain's stable version.
- **After landing, `main` runs only what no earlier run has passed.** What the pull request tested counts when `main` has exactly its files. After a skill change, the pull request's run with stable GBrain counts as that and no more; the oldest GBrain counts from the last commit before it that passed, as long as no installer file has changed since.
- **The required `install tests` check starts at the same time and watches the others.** It is green when each has passed its tests.
- **The code comes in one download.** A checkout that leaves out `bench/results/` has `filter: blob:limit=1g`. Without it, GitHub sends the files in a second answer, which at times took half a minute.
- **The machines are Ubicloud's premium ones.** Its standard machines and GitHub's were at times all busy, and then a job waited one to two minutes for its start. Code from outside forks never runs on them.

## When it gets slower

1. Look at the slowest jobs of the run, and at how long each waited for its machine (`created_at` to `started_at` in GitHub's API).
2. When some install test machines take much longer than others, renew the times and commit the table:

   ```sh
   mkdir -p logs/<id>
   gh api repos/garrytan/gskills/actions/runs/<id>/logs > logs.zip && unzip -q logs.zip -d logs/<id>
   node tools/ci/test-times.mjs logs/*
   ```

   Use three or more finished runs. The table is never renewed by itself: two machines that read different tables could leave a test out without anyone noticing.
3. When all of them take longer, raise `SHARDS` or `SHARDS_FLOOR_SMALL` in `tools/ci/install-plan.mjs` and the list in `.github/workflows/install.yml`. A test says when the two differ.
4. A single test over 60 seconds can't be divided. Split it, or give it less to install.
5. A change to custody or its runner also starts the custody dry run on Docker, which takes as long as the slowest install tests: it builds two images and then runs for 50 seconds. The first image is built beside the checkout. Anything more it does belongs there too, not after it.

6. The two minutes count from the push. Open the pull request right after it: nothing starts before that.

## What a change doesn't test with the oldest GBrain

[`floor-leaves-out.json`](floor-leaves-out.json) names install tests that take 3 seconds or more and ask the oldest GBrain nothing new: another test that stays asks the same question from the same place in gskills, and gets the same kind of answer. The list comes from a recording of every GBrain call in a complete run with both versions. These tests still run with stable GBrain on every change.

- Any test that isn't on the list runs with the oldest GBrain too: a new one, a renamed one, and one in a new file.
- **Every test runs with the oldest, the stable and the newest GBrain once a day on `main`**, and whenever someone starts `gh workflow run install.yml --ref main`.
- **A release needs all of them with the oldest GBrain on exactly its commit.** `tools/release/main-checks.mjs` stops the release otherwise and names the command that starts them. The jobs of a change are called `GBrain floor-small`, those of a complete run `GBrain floor`, so nothing can take one for the other.
- If a complete run with the oldest GBrain finds a fault that the change's own checks didn't, take that test off the list. If it isn't the only one, empty the list (`{}`) and raise `SHARDS_FLOOR_SMALL` to `SHARDS`: then every change tests everything again.

## When you add a test

Nothing to do: it runs, and the next renewal of the table gives it its own time. An install test file that never starts GBrain can go into `WITHOUT_GBRAIN` in `tools/ci/install-files.mjs`; it then runs once instead of once for each GBrain version.

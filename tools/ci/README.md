# How the checks stay under two minutes

Every check of a pull request should be green within two minutes of the push. The times below are from January 2027.

## What a run looks like

About 60 jobs start at once. A machine is ready after 15 seconds, has its programs after 25, and tests for 35 to 60 seconds. The last check ends 95 to 100 seconds after the push. So no job can wait for another one: a second machine would add 15 to 25 seconds.

- **The install tests are divided by time.** [`tools/ci/install-plan.mjs`](install-plan.mjs) gives each of 37 machines tests that take about the same time, longest first. Each machine makes the same choice by itself, from the same files. A test that isn't in the table of times still runs; it counts as an average one.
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
3. When all of them take longer, raise `SHARDS` in `tools/ci/install-plan.mjs` and the list in `.github/workflows/install.yml`. A test says when the two differ.
4. A single test over 60 seconds can't be divided. Split it, or give it less to install.
5. A change to custody or its runner also starts the custody dry run on Docker, which takes as long as the slowest install tests: it builds two images and then runs for 50 seconds. The first image is built beside the checkout. Anything more it does belongs there too, not after it.

6. The two minutes count from the push. Open the pull request right after it: nothing starts before that.

## When you add a test

Nothing to do: it runs, and the next renewal of the table gives it its own time. An install test file that never starts GBrain can go into `WITHOUT_GBRAIN` in `tools/ci/install-files.mjs`; it then runs once instead of once for each GBrain version.

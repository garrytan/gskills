// The Docker rig for GBrain-install arms: the pinned runner's own rig (src/skill-eval/cli/run-host.ts dockerRig) with
// one change. Instead of installing loose skill folders, it takes the arms gskills-eval built (src/arms.ts), each a real
// GBrain and gskills install in its own image, and adds this run's calibration copy of each arm that holds the target:
// every copy of the target's SKILL.md with the run's sentinel appended. The lease, the trial network, the metering proxy,
// the sandboxes and close() are the runner's, called the same way.
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { join } from "node:path";
import { imageFrom, imageId, type ArmBuild } from "./arms.ts";
import { replaceFile } from "./custody.ts";
import { load } from "./runner.ts";

type Env = Record<string, string | undefined>;
const PROVIDER_KEYS = ["ANTHROPIC_API_KEY", "OPENAI_API_KEY", "OPENROUTER_API_KEY"];

/** The runner arm name each built arm stands in for, and its build. */
export type RigArms = Record<string, ArmBuild>;

/** The arms map the runner reads. An arm the call runs bare (untouched, or one with no copy the host loads) gets no skill,
 * because the runner's calibration reads whether an arm holds the skill from this map and its sentinels from the call. */
export function runnerArms(builds: RigArms, callArms: { name: string; kind: string }[]) {
  const overlay = new Set(callArms.filter((a) => a.kind === "overlay").map((a) => a.name));
  return Object.fromEntries(Object.entries(builds).map(([name, b]) => [name, { name, tree_sha256: b.home_tree_sha256, skill: overlay.has(name) ? b.skill : null, gstack: null, plugins: b.plugins, layers: [{ src: b.home, dest: "" }], provenance: { kind: "gbrain-install", loadout: { ...b.loadout, seed: null }, key: b.key, gbrain_version: b.gbrain_version } }]));
}

export async function gbrainRig(builds: RigArms, docker = "docker") {
  const [{ stateRoot, checkImagePin }, { dockerSandbox }, { openLocalLedger }, { journaledStop, openLease, settleLease }, { rigAdmission, hostFingerprint }, proxy, { ProxyControl }, { sentinelFor, withSentinel }] = await Promise.all([
    load("src/trial/image.ts"), load("src/trial/sandbox.ts"), load("src/runner/ledger/local.ts"), load("src/runner/ledger/ledger.ts"), load("src/rig/admission.ts"), load("src/trial/proxy.ts"), load("src/runner/proxy/metering-proxy.ts"), load("src/adapters/calibration.ts"),
  ]);
  const uid = (process.getuid?.() ?? 1000) + ":" + (process.getgid?.() ?? 1000);
  return (call: any, o: { env: Env; nonce: string; cap: number; lease?: string }) => {
    const bin = o.env.GSTACK_EVALS_DOCKER_BIN || docker;
    const state = stateRoot(o.env);
    const pin = checkImagePin({ state, docker: bin });
    if (!pin.ok) throw new Error(pin.code + ": " + pin.message);
    const arms = runnerArms(builds, call.arms.arms);
    const images = new Map<string, string>();
    const made: string[] = [];
    const undo: (() => void)[] = [() => { for (const tag of made) dockerRm(bin, tag); }];
    try {
      for (const [name, arm] of Object.entries(builds)) {
        if (!imageId(bin, arm.image)) throw new Error("E_IMAGE_STALE: arm " + name + "'s image " + arm.image + " is gone; run gskills-eval build again");
        images.set(name, arm.image);
        images.set(name + "#calibration", arm.image);
        if (!arms[name]!.skill) continue;
        const layer = join(call.resume?.dir ?? call.out.path, "calibration", "arms", name);
        rmSync(layer, { recursive: true, force: true });
        for (const c of arm.copies) {
          mkdirSync(join(layer, c.dir), { recursive: true });
          writeFileSync(join(layer, c.dir, "SKILL.md"), withSentinel(readFileSync(join(arm.home, c.dir, "SKILL.md"), "utf8"), sentinelFor(o.nonce, name)));
        }
        const tag = arm.image + "-cal-" + randomBytes(4).toString("hex");
        imageFrom(bin, arm.image, layer, tag, uid);
        made.push(tag);
        images.set(name + "#calibration", tag);
      }
      const local = openLocalLedger(call.ledger);
      const lease = o.lease
        ? { lease_id: o.lease }
        : openLease(call.record.path, local, { item: call.item, run_id: call.runId, amount_micros: o.cap, requireAdmission: rigAdmission({ proof: "trial", fingerprint: (proof: any) => hostFingerprint(proof, bin) }), ...(call.stage ? { stage: call.stage } : {}) });
      undo.unshift(() => settleLease(call.record.path, local, lease.lease_id));
      const network = proxy.createTrialNetwork(bin);
      undo.unshift(() => proxy.removeTrialNetwork(network, bin));
      const internal = networkInternal(bin, network.name);
      mkdirSync(call.out.path, { recursive: true });
      replaceFile(join(call.out.path, "gskills-network.json"), JSON.stringify({ internal }) + "\n");
      if (!internal) throw new Error("E_EGRESS_OPEN: the trial network " + network.name + " is not internal, so a session could reach hosts past the metering proxy");
      const token = randomBytes(32).toString("hex");
      const providerKeys = Object.fromEntries(PROVIDER_KEYS.flatMap((k) => (o.env[k] ? [[k, o.env[k]!]] : [])));
      const handle = proxy.startProxyContainer({ image: pin.pin.tag, net: network, dir: join(call.out.path, "proxy"), ledger: call.ledger.path, leaseId: lease.lease_id, managementToken: token, retry: { attempts: 3, elapsed_ms: 300_000 }, providerKeys, docker: bin });
      const control = new ProxyControl(handle.socket, token);
      const home = "/home/agent";
      return {
        baseUrl: handle.baseUrl,
        network: network.name,
        imageDigest: pin.pin.digest,
        recovery: { lease_id: lease.lease_id, proxy_container: handle.container, journal: handle.journal },
        bind: (request: unknown) => control.bind(request),
        finalize: (meterId: string) => control.finalize(meterId),
        arms,
        sandbox: (arm: string, calibration: boolean) => dockerSandbox({ trialImage: pin.pin.tag, armImage: images.get(calibration ? arm + "#calibration" : arm)!, docker: bin }),
        judgeSandbox: () => dockerSandbox({ trialImage: pin.pin.tag, docker: bin }),
        egress() {
          const work = join(call.out.path, "calibration", "egress");
          mkdirSync(work, { recursive: true });
          const s = dockerSandbox({ trialImage: pin.pin.tag, docker: bin }).agent("egress", { work, env: { PATH: "/usr/local/bin:/usr/bin:/bin", HOME: home }, network: network.name });
          try {
            const r = s.exec("curl -sS -m 5 -o /dev/null -w '%{http_code}' https://example.com", 20_000);
            return { open: r.exitCode === 0, detail: "curl https://example.com exited " + r.exitCode + " " + (r.stdout + r.stderr).trim().slice(0, 200) };
          } finally {
            s.stop();
          }
        },
        async close(closeOpts?: { cap_stop?: string }) {
          const { settled } = await proxy.recoverRun({ stopProxy: () => handle.stop(), journal: handle.journal, ledger: local, settle: (journaled: { cap_stops?: readonly string[] } = {}) => settleLease(call.record.path, local, lease.lease_id, undefined, closeOpts?.cap_stop ?? (typeof journaledStop === "function" ? journaledStop(local, lease.lease_id, journaled) : undefined)) });
          proxy.removeTrialNetwork(network, bin);
          for (const tag of made) dockerRm(bin, tag);
          return { committed: settled.spent_micros, unknown: settled.unknown_calls, lease_id: lease.lease_id, held: settled.unknown_micros };
        },
      };
    } catch (error) {
      for (const step of undo) step();
      throw error;
    }
  };
}

/** Whether Docker reports the network as internal (no route out but through the containers on it). */
export function networkInternal(bin: string, name: string): boolean {
  const r = Bun.spawnSync([bin, "network", "inspect", "--format", "{{.Internal}}", name], { stdout: "pipe", stderr: "ignore" });
  return r.exitCode === 0 && r.stdout.toString().trim() === "true";
}

function dockerRm(bin: string, tag: string): void {
  Bun.spawnSync([bin, "image", "rm", "-f", tag], { stdout: "ignore", stderr: "ignore" });
}

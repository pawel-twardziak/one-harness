// The Pi agent directory a container run gets in place of the host's: the host's directory is never mounted, because
// Pi on the host loads extensions, skills and prompts from it, so a model that could write there could run code on the
// host the next time Pi starts.
import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { resolvePiEntry } from "./invocation.js";

export interface AgentDirOpts {
  hostAgentDir: string;
  /** How long the copied OAuth token must stay valid: the run's time limit plus a margin. */
  minValidityMinutes: number;
  /** Makes Pi on the host refresh `provider`'s OAuth token, under its lock, if it expires sooner than `minutes`. */
  printBearer?: (provider: string, minutes: number) => void;
}

/** Copied: Pi in the container reads its defaults and model lists from them. */
const COPIED = ["settings.json", "models.json", "models-store.json"];

/**
 * settings.json without `packages`: runs load no extensions, skills or prompt templates, so Pi would only install the
 * packages with npm at every start of a container.
 */
function copySettings(from: string, to: string): void {
  const { packages: _unused, ...rest } = JSON.parse(readFileSync(from, "utf8")) as Record<string, unknown>;
  writeFileSync(to, JSON.stringify(rest, null, 2));
}

/**
 * Writes into `outDir` the container's Pi agent dir: copies of the files in COPIED and an auth.json with only
 * `provider`'s login. An OAuth login is refreshed on the host first and copied without its refresh token: a refresh
 * spends the single-use refresh token, so a refresh in the container would log the host out. Pi in the container does
 * not refresh a token that stays valid for the whole run.
 */
export function prepareAgentDir(provider: string, outDir: string, opts: AgentDirOpts): void {
  for (const f of COPIED) {
    const from = join(opts.hostAgentDir, f);
    if (!existsSync(from)) continue;
    if (f === "settings.json") copySettings(from, join(outDir, f));
    else copyFileSync(from, join(outDir, f));
  }
  const authFile = join(opts.hostAgentDir, "auth.json");
  const read = () => (existsSync(authFile) ? (JSON.parse(readFileSync(authFile, "utf8")) as Record<string, Record<string, unknown> | null>)[provider] : undefined);
  let entry = read();
  if (entry?.type === "oauth") {
    (opts.printBearer ?? printBearer)(provider, opts.minValidityMinutes);
    entry = { ...read(), refresh: "" };
  }
  writeFileSync(join(outDir, "auth.json"), JSON.stringify(entry ? { [provider]: entry } : {}, null, 2));
}

function printBearer(provider: string, minutes: number): void {
  // The token goes to a pipe that is dropped, never to a log.
  const r = spawnSync(process.execPath, [resolvePiEntry(), "auth", "print-bearer-token", "--provider", provider, "--min-expiry", `${minutes}m`], {
    encoding: "utf8", windowsHide: true, timeout: 120_000,
  });
  if (r.status !== 0) {
    throw new Error(`pi auth print-bearer-token --provider ${provider} --min-expiry ${minutes}m failed (exit ${r.status}): ` +
      `${(r.stderr || r.error?.message || "").trim()}. The provider may issue tokens shorter than the run's maxMinutes + 7 minutes.`);
  }
}

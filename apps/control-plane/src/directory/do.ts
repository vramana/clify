import { DurableObject } from "cloudflare:workers";
import type { TeamRpc } from "../contracts.ts";
import { type Env, teamStub } from "../env.ts";
import { type SecretBox, secretBox } from "../lib/crypto.ts";
import { type Directory, makeDirectory } from "./directory.ts";

type Args<K extends keyof Directory> = Parameters<Directory[K]>;

/** One instance, name "directory". Implements `DirectoryRpc` plus the /auth and /github flows. */
export class DirectoryDO extends DurableObject<Env> implements Directory {
  readonly #directory: Directory;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    let box: Promise<SecretBox> | undefined;
    this.#directory = makeDirectory({
      storage: ctx.storage,
      secrets: () => (box ??= secretBox(env.MASTER_KEY)),
      publicUrl: env.PUBLIC_URL,
      setupToken: env.SETUP_TOKEN,
      now: Date.now,
      fetch: (input, init) => fetch(input, init),
      initTeam: (input) => (teamStub(env, input.teamId) as unknown as TeamRpc).init(input),
    });
  }

  authenticate(...a: Args<"authenticate">) {
    return this.#directory.authenticate(...a);
  }
  teamsOfUser(...a: Args<"teamsOfUser">) {
    return this.#directory.teamsOfUser(...a);
  }
  teamForInstallation(...a: Args<"teamForInstallation">) {
    return this.#directory.teamForInstallation(...a);
  }
  linkInstallation(...a: Args<"linkInstallation">) {
    return this.#directory.linkInstallation(...a);
  }
  githubApp() {
    return this.#directory.githubApp();
  }
  authenticateAgent(...a: Args<"authenticateAgent">) {
    return this.#directory.authenticateAgent(...a);
  }
  createEnrollment(...a: Args<"createEnrollment">) {
    return this.#directory.createEnrollment(...a);
  }
  redeemEnrollment(...a: Args<"redeemEnrollment">) {
    return this.#directory.redeemEnrollment(...a);
  }
  revokeAgent(...a: Args<"revokeAgent">) {
    return this.#directory.revokeAgent(...a);
  }
  claimDomains(...a: Args<"claimDomains">) {
    return this.#directory.claimDomains(...a);
  }
  releaseDomains(...a: Args<"releaseDomains">) {
    return this.#directory.releaseDomains(...a);
  }
  listMembers(...a: Args<"listMembers">) {
    return this.#directory.listMembers(...a);
  }
  createInvite(...a: Args<"createInvite">) {
    return this.#directory.createInvite(...a);
  }
  removeMember(...a: Args<"removeMember">) {
    return this.#directory.removeMember(...a);
  }
  listApiTokens(...a: Args<"listApiTokens">) {
    return this.#directory.listApiTokens(...a);
  }
  createApiToken(...a: Args<"createApiToken">) {
    return this.#directory.createApiToken(...a);
  }
  revokeApiToken(...a: Args<"revokeApiToken">) {
    return this.#directory.revokeApiToken(...a);
  }
  githubAppStatus() {
    return this.#directory.githubAppStatus();
  }
  listInstallations(...a: Args<"listInstallations">) {
    return this.#directory.listInstallations(...a);
  }
  setGithubPrivateKey(...a: Args<"setGithubPrivateKey">) {
    return this.#directory.setGithubPrivateKey(...a);
  }
  rotateGithubWebhookSecret() {
    return this.#directory.rotateGithubWebhookSecret();
  }

  resolveSession(...a: Args<"resolveSession">) {
    return this.#directory.resolveSession(...a);
  }
  registerOptions(...a: Args<"registerOptions">) {
    return this.#directory.registerOptions(...a);
  }
  registerVerify(...a: Args<"registerVerify">) {
    return this.#directory.registerVerify(...a);
  }
  loginOptions() {
    return this.#directory.loginOptions();
  }
  loginVerify(...a: Args<"loginVerify">) {
    return this.#directory.loginVerify(...a);
  }
  reauthOptions(...a: Args<"reauthOptions">) {
    return this.#directory.reauthOptions(...a);
  }
  reauthVerify(...a: Args<"reauthVerify">) {
    return this.#directory.reauthVerify(...a);
  }
  recover(...a: Args<"recover">) {
    return this.#directory.recover(...a);
  }
  logout(...a: Args<"logout">) {
    return this.#directory.logout(...a);
  }
  verifyGithubWebhook(...a: Args<"verifyGithubWebhook">) {
    return this.#directory.verifyGithubWebhook(...a);
  }
  recordInstallation(...a: Args<"recordInstallation">) {
    return this.#directory.recordInstallation(...a);
  }
  removeInstallation(...a: Args<"removeInstallation">) {
    return this.#directory.removeInstallation(...a);
  }
  githubSetup(...a: Args<"githubSetup">) {
    return this.#directory.githubSetup(...a);
  }
  githubCallback(...a: Args<"githubCallback">) {
    return this.#directory.githubCallback(...a);
  }
  githubInstallStart(...a: Args<"githubInstallStart">) {
    return this.#directory.githubInstallStart(...a);
  }
  githubInstalled(...a: Args<"githubInstalled">) {
    return this.#directory.githubInstalled(...a);
  }
}

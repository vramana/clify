/**
 * Users and how they prove who they are: passkeys (WebAuthn credentials) and recovery codes.
 *
 * Recovery codes are shown once, stored as SHA-256 hashes of their normalized form and
 * deleted when used.
 */
import type { UserId } from "../contracts.ts";
import { randomBytes, randomId, sha256Hex } from "../lib/crypto.ts";
import type { Storage } from "../lib/sql.ts";

const RECOVERY_CODE_COUNT = 10;
const RECOVERY_ALPHABET = "abcdefghjkmnpqrstuvwxyz23456789";

export interface User {
  readonly id: UserId;
  readonly name: string;
  /** WebAuthn user handle (base64url of 32 random bytes). */
  readonly handle: string;
}

/** A verified WebAuthn credential, ready to store. */
export interface Passkey {
  readonly id: string;
  /** base64url COSE_Key */
  readonly publicKey: string;
  readonly alg: number;
  readonly signCount: number;
  readonly transports: ReadonlyArray<string>;
}

export interface CredentialDescriptor {
  readonly type: "public-key";
  readonly id: string;
  readonly transports?: ReadonlyArray<string>;
}

/** A user whose row is not written yet. */
export interface NewUser extends User {
  /** Shown to the user once; only hashes are stored. */
  readonly recoveryCodes: ReadonlyArray<string>;
  /** Writes the user, the passkey and the recovery codes. Synchronous, so it can join the caller's transaction. */
  insert(passkey: Passkey): void;
}

export interface Identities {
  hasUsers(): boolean;
  user(userId: UserId): User | undefined;
  newUser(input: { readonly name: string; readonly handle: string }): Promise<NewUser>;

  /** The user's passkeys, oldest first, as WebAuthn credential descriptors. */
  passkeysOf(userId: UserId): CredentialDescriptor[];
  isRegistered(credentialId: string): boolean;
  addPasskey(userId: UserId, passkey: Passkey): void;
  /** The stored passkey and its owner, for assertion verification. */
  passkey(
    credentialId: string,
  ): { readonly user: User; readonly publicKey: string; readonly signCount: number } | undefined;
  /** Stores the sign count of a verified assertion. */
  recordPasskeyUse(credentialId: string, signCount: number): void;

  /**
   * Deletes the recovery code and calls `onRedeemed` in the same transaction.
   * Case, spaces and dashes in `code` are ignored. Undefined when the code is unknown or used.
   */
  redeemRecoveryCode(
    code: string,
    onRedeemed: (userId: UserId) => void,
  ): Promise<UserId | undefined>;
}

const recoveryCode = (): string => {
  const chars = [...randomBytes(10)].map((b) => RECOVERY_ALPHABET[b % RECOVERY_ALPHABET.length]);
  return `${chars.slice(0, 5).join("")}-${chars.slice(5).join("")}`;
};

const hashRecoveryCode = (code: string) => sha256Hex(code.toLowerCase().replace(/[^a-z0-9]/g, ""));

export const makeIdentities = (storage: Storage, now: () => number): Identities => {
  const sql = storage.sql;

  const user = (userId: string) =>
    sql
      .exec<{ id: string; name: string; handle: string }>(
        "SELECT id, name, handle FROM users WHERE id = ?",
        userId,
      )
      .toArray()[0];

  const addPasskey = (userId: string, passkey: Passkey) => {
    sql.exec(
      `INSERT INTO credentials (id, user_id, public_key, alg, sign_count, transports, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      passkey.id,
      userId,
      passkey.publicKey,
      passkey.alg,
      passkey.signCount,
      JSON.stringify(passkey.transports),
      now(),
    );
  };

  return {
    hasUsers: () => sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM users").one().n > 0,

    user,

    newUser: async ({ name, handle }) => {
      const recoveryCodes = Array.from({ length: RECOVERY_CODE_COUNT }, recoveryCode);
      const hashes = await Promise.all(recoveryCodes.map(hashRecoveryCode));
      const id = randomId("u");
      return {
        id,
        name,
        handle,
        recoveryCodes,
        insert: (passkey) => {
          const t = now();
          sql.exec(
            "INSERT INTO users (id, name, handle, created_at) VALUES (?, ?, ?, ?)",
            id,
            name,
            handle,
            t,
          );
          addPasskey(id, passkey);
          for (const hash of hashes) {
            sql.exec(
              "INSERT INTO recovery_codes (hash, user_id, created_at) VALUES (?, ?, ?)",
              hash,
              id,
              t,
            );
          }
        },
      };
    },

    passkeysOf: (userId) =>
      sql
        .exec<{ id: string; transports: string }>(
          "SELECT id, transports FROM credentials WHERE user_id = ? ORDER BY created_at",
          userId,
        )
        .toArray()
        .map((c) => {
          const transports = JSON.parse(c.transports) as string[];
          return transports.length > 0
            ? { type: "public-key", id: c.id, transports }
            : { type: "public-key", id: c.id };
        }),

    isRegistered: (credentialId) =>
      sql.exec("SELECT id FROM credentials WHERE id = ?", credentialId).toArray().length > 0,

    addPasskey,

    passkey: (credentialId) => {
      const stored = sql
        .exec<{ user_id: string; public_key: string; sign_count: number }>(
          "SELECT user_id, public_key, sign_count FROM credentials WHERE id = ?",
          credentialId,
        )
        .toArray()[0];
      if (!stored) return undefined;
      const owner = user(stored.user_id);
      if (!owner) return undefined;
      return { user: owner, publicKey: stored.public_key, signCount: stored.sign_count };
    },

    recordPasskeyUse: (credentialId, signCount) => {
      sql.exec(
        "UPDATE credentials SET sign_count = ?, last_used_at = ? WHERE id = ?",
        signCount,
        now(),
        credentialId,
      );
    },

    redeemRecoveryCode: async (code, onRedeemed) => {
      const hash = await hashRecoveryCode(code);
      return storage.transactionSync(() => {
        const row = sql
          .exec<{ user_id: string }>(
            "DELETE FROM recovery_codes WHERE hash = ? RETURNING user_id",
            hash,
          )
          .toArray()[0];
        if (row) onRedeemed(row.user_id);
        return row?.user_id;
      });
    },
  };
};

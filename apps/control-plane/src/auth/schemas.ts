/** Request bodies of the /auth endpoints (docs/auth-api.md). */
import { Schema } from "effect";

const B64 = Schema.String.check(Schema.isPattern(/^[A-Za-z0-9_-]*$/));
const Name = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(64));
const Token = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(256));

export const RegisterOptionsBody = Schema.Struct({
  name: Schema.optionalKey(Name),
  setupToken: Schema.optionalKey(Token),
  inviteToken: Schema.optionalKey(Token),
});
export type RegisterOptionsBody = typeof RegisterOptionsBody.Type;

export const RegistrationCredential = Schema.Struct({
  id: B64,
  rawId: B64,
  type: Schema.Literal("public-key"),
  response: Schema.Struct({
    clientDataJSON: B64,
    attestationObject: B64,
    transports: Schema.optionalKey(Schema.Array(Schema.String.check(Schema.isMaxLength(32)))),
  }),
});
export type RegistrationCredential = typeof RegistrationCredential.Type;

export const AssertionCredential = Schema.Struct({
  id: B64,
  rawId: B64,
  type: Schema.Literal("public-key"),
  response: Schema.Struct({
    clientDataJSON: B64,
    authenticatorData: B64,
    signature: B64,
    userHandle: Schema.optionalKey(Schema.NullOr(B64)),
  }),
});
export type AssertionCredential = typeof AssertionCredential.Type;

const ChallengeId = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(64));

export const RegisterVerifyBody = Schema.Struct({
  challengeId: ChallengeId,
  credential: RegistrationCredential,
});

export const AssertionVerifyBody = Schema.Struct({
  challengeId: ChallengeId,
  credential: AssertionCredential,
});

export const RecoverBody = Schema.Struct({ code: Token });

export const EmptyBody = Schema.Struct({});

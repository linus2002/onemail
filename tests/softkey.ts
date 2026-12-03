/** A software authenticator for tests: makes the same attestation ("none") and assertions a real passkey would. */
import { createHash, generateKeyPairSync, randomBytes, sign, type KeyObject } from "node:crypto";
import { isoCBOR } from "@simplewebauthn/server/helpers";
import { env } from "@/server/env";

export const b64 = (b: Uint8Array | Buffer) => Buffer.from(b).toString("base64url");
const sha = (b: Uint8Array | Buffer | string) => createHash("sha256").update(b).digest();

export class SoftKey {
  readonly id = randomBytes(16);
  private readonly key: KeyObject;
  private readonly cose: Uint8Array;
  counter = 0;
  constructor(private readonly origin = new URL(env().APP_ORIGIN).origin, private readonly rpId = new URL(env().APP_ORIGIN).hostname) {
    const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
    this.key = privateKey;
    const jwk = publicKey.export({ format: "jwk" });
    this.cose = isoCBOR.encode(new Map<number, number | Uint8Array>([[1, 2], [3, -7], [-1, 1], [-2, Buffer.from(jwk.x!, "base64url")], [-3, Buffer.from(jwk.y!, "base64url")]]));
  }
  private authData(flags: number, extra: Buffer = Buffer.alloc(0)) {
    const count = Buffer.alloc(4); count.writeUInt32BE(this.counter);
    return Buffer.concat([sha(this.rpId), Buffer.from([flags]), count, extra]);
  }
  register(challenge: string, origin = this.origin) {
    const len = Buffer.alloc(2); len.writeUInt16BE(this.id.length);
    const authData = this.authData(0x45, Buffer.concat([Buffer.alloc(16), len, this.id, Buffer.from(this.cose)]));
    const attestationObject = isoCBOR.encode(new Map<string, unknown>([["fmt", "none"], ["attStmt", new Map()], ["authData", authData]]) as never);
    const clientDataJSON = Buffer.from(JSON.stringify({ type: "webauthn.create", challenge, origin, crossOrigin: false }));
    return { id: b64(this.id), rawId: b64(this.id), type: "public-key" as const, clientExtensionResults: {},
      response: { clientDataJSON: b64(clientDataJSON), attestationObject: b64(attestationObject), transports: ["internal" as const] } };
  }
  /** userVerified = false: the device didn't check a fingerprint, face or PIN (flags UP only). */
  assert(challenge: string, origin = this.origin, userVerified = true) {
    if (this.counter) this.counter++;
    const authenticatorData = this.authData(userVerified ? 0x05 : 0x01);
    const clientDataJSON = Buffer.from(JSON.stringify({ type: "webauthn.get", challenge, origin, crossOrigin: false }));
    const signature = sign("sha256", Buffer.concat([authenticatorData, sha(clientDataJSON)]), this.key);
    return { id: b64(this.id), rawId: b64(this.id), type: "public-key" as const, clientExtensionResults: {},
      response: { clientDataJSON: b64(clientDataJSON), authenticatorData: b64(authenticatorData), signature: b64(signature) } };
  }
}


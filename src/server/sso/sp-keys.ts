/**
 * The service provider's own key pair, one per organization: signs the AuthnRequests and logout
 * messages we send, and decrypts assertions an identity provider encrypts to us. The certificate is
 * self-signed (identity providers trust it because it's in our metadata), RSA 2048 / SHA-256, valid
 * for 10 years. The private key is stored encrypted (APP_ENCRYPTION_KEY).
 */
// Must come before @peculiar/x509: its tsyringe dependency needs the Reflect polyfill at load time.
import "reflect-metadata";
import { webcrypto } from "node:crypto";
import * as x509 from "@peculiar/x509";

x509.cryptoProvider.set(webcrypto as unknown as Crypto);

const ALG = { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256", publicExponent: new Uint8Array([1, 0, 1]), modulusLength: 2048 } as const;
const pem = (label: string, der: ArrayBuffer) =>
  `-----BEGIN ${label}-----\n${Buffer.from(der).toString("base64").match(/.{1,64}/g)!.join("\n")}\n-----END ${label}-----\n`;

export async function generateSpKeyPair(orgId: string, now = new Date()): Promise<{ privateKeyPem: string; certPem: string }> {
  const keys = await webcrypto.subtle.generateKey(ALG, true, ["sign", "verify"]) as CryptoKeyPair;
  const cert = await x509.X509CertificateGenerator.createSelfSigned({
    serialNumber: Buffer.from(webcrypto.getRandomValues(new Uint8Array(16))).toString("hex").replace(/^[89a-f]/, "1"),
    name: `CN=Relaymail SAML ${orgId.slice(0, 8)}`,
    notBefore: new Date(now.getTime() - 60_000),
    notAfter: new Date(now.getTime() + 10 * 365 * 86400_000),
    signingAlgorithm: ALG,
    keys,
    extensions: [new x509.KeyUsagesExtension(x509.KeyUsageFlags.digitalSignature | x509.KeyUsageFlags.keyEncipherment, true)],
  });
  const pkcs8 = await webcrypto.subtle.exportKey("pkcs8", keys.privateKey);
  return { privateKeyPem: pem("PRIVATE KEY", pkcs8), certPem: cert.toString("pem") };
}

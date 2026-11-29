// Patents: https://sdk.idside.eu/patents
// This software may be covered by the patents and applications listed there.

/**
 * A throwaway self-signed certificate for 127.0.0.1, built for one test run.
 *
 * Several provider routes dial `wss://` whatever the base URL says, so the local
 * server they are pointed at has to speak TLS, and `node:crypto` signs but does
 * not issue certificates. This writes the few DER structures an X.509 v3
 * certificate needs — enough for Node's TLS stack to trust it once it is added
 * to the default CA list — and nothing is ever written to disk.
 */

import { generateKeyPairSync, randomBytes, sign, X509Certificate } from "node:crypto";

function length(size: number): Buffer {
  if (size < 0x80) return Buffer.from([size]);
  const bytes: number[] = [];
  for (let rest = size; rest > 0; rest >>= 8) bytes.unshift(rest & 0xff);
  return Buffer.from([0x80 | bytes.length, ...bytes]);
}

function tlv(tag: number, ...parts: Buffer[]): Buffer {
  const body = Buffer.concat(parts);
  return Buffer.concat([Buffer.from([tag]), length(body.length), body]);
}

const sequence = (...parts: Buffer[]): Buffer => tlv(0x30, ...parts);
const oid = (hex: string): Buffer => tlv(0x06, Buffer.from(hex, "hex"));
const ECDSA_SHA256 = "2a8648ce3d040302"; // pragma: allowlist secret (an OID, ecdsa-with-SHA256)

function utcTime(date: Date): Buffer {
  const text = date.toISOString().replace(/[-:T]/g, "").slice(2, 14) + "Z";
  return tlv(0x17, Buffer.from(text, "ascii"));
}

export interface Certificate {
  /** PEM certificate, to add to the default CA list. */
  readonly cert: string;
  /** PEM private key, for the server only. */
  readonly key: string;
}

export function selfSignedCertificate(): Certificate {
  const { publicKey, privateKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
  const name = sequence(tlv(0x31, sequence(oid("550403"), tlv(0x0c, Buffer.from("127.0.0.1")))));
  const now = Date.now();
  const extensions = tlv(
    0xa3,
    sequence(
      // subjectAltName: IP 127.0.0.1
      sequence(oid("551d11"), tlv(0x04, sequence(tlv(0x87, Buffer.from([127, 0, 0, 1]))))),
      // basicConstraints: CA, critical, so it can anchor its own chain
      sequence(oid("551d13"), tlv(0x01, Buffer.from([0xff])), tlv(0x04, sequence(tlv(0x01, Buffer.from([0xff]))))),
    ),
  );
  const tbs = sequence(
    tlv(0xa0, tlv(0x02, Buffer.from([2]))),
    tlv(0x02, Buffer.concat([Buffer.from([1]), randomBytes(8)])),
    sequence(oid(ECDSA_SHA256)),
    name,
    sequence(utcTime(new Date(now - 3_600_000)), utcTime(new Date(now + 86_400_000))),
    name,
    publicKey.export({ type: "spki", format: "der" }),
    extensions,
  );
  const signature = sign("sha256", tbs, privateKey);
  const der = sequence(tbs, sequence(oid(ECDSA_SHA256)), tlv(0x03, Buffer.concat([Buffer.from([0]), signature])));
  const body = der.toString("base64").replace(/(.{64})/g, "$1\n");
  const cert = `-----BEGIN CERTIFICATE-----\n${body}\n-----END CERTIFICATE-----\n`.replace("\n\n", "\n");
  new X509Certificate(cert); // throws if the structure above is wrong
  return { cert, key: privateKey.export({ type: "pkcs8", format: "pem" }).toString() };
}

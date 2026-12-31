import { verify, X509Certificate } from 'node:crypto';

/**
 * Who built a package on npm, from the provenance npm keeps with it: a statement about one package, version and
 * hash, signed with a certificate that Sigstore gave to the workflow that ran. npm audit signatures checks the
 * certificate and its log, but tells nobody whose it is, so sf reads that here (SECURITY.md, What sf installs).
 */

const PROVENANCE = 'https://slsa.dev/provenance/v1';

export interface Built {
  name: string;
  version: string;
  /** Of what is installed, as npm writes it: sha512-<base64>. */
  integrity: string;
}

/** Throws, saying why, unless `workflow` (https://github.com/<repo>/.github/workflows/<file>@refs/tags/<tag>) built it. */
export function checkBuiltBy(workflow: string, built: Built, answer: unknown): void {
  const all = (answer as { attestations?: unknown } | undefined)?.attestations;
  const found = Array.isArray(all) ? all.filter((a) => a?.predicateType === PROVENANCE) : [];
  if (found.length !== 1) throw new Error('npm has no record of who built it');
  let payload: Buffer, type: string, signature: Buffer, cert: X509Certificate, statement: any;
  try {
    const { dsseEnvelope: signed, verificationMaterial: by } = found[0].bundle;
    type = String(signed.payloadType);
    payload = Buffer.from(signed.payload, 'base64');
    if (signed.signatures.length !== 1) throw new Error();
    signature = Buffer.from(signed.signatures[0].sig, 'base64');
    cert = new X509Certificate(Buffer.from((by.certificate ?? by.x509CertificateChain.certificates[0]).rawBytes, 'base64'));
    statement = JSON.parse(payload.toString());
  } catch {
    throw new Error("npm's record of who built it can't be read");
  }
  // What is signed is the statement with its type and length (DSSE).
  const said = Buffer.concat([Buffer.from(`DSSEv1 ${Buffer.byteLength(type)} ${type} ${payload.length} `), payload]);
  if (!verify('sha256', said, cert.publicKey, signature)) throw new Error("the signature on npm's record of who built it is wrong");
  const [subject, more] = Array.isArray(statement?.subject) ? statement.subject : [];
  const hash = /^sha512-([A-Za-z0-9+/]{86}==)$/.exec(built.integrity)?.[1];
  if (!hash || more || statement.predicateType !== PROVENANCE || subject?.name !== `pkg:npm/${built.name.replaceAll('@', '%40')}@${built.version}`
    || subject.digest?.sha512 !== Buffer.from(hash, 'base64').toString('hex')) throw new Error("npm's record of who built it is about something else");
  if (cert.subjectAltName !== `URI:${workflow}`) throw new Error(`it was not built by ${workflow.replace(/^https:\/\//, '')}`);
}

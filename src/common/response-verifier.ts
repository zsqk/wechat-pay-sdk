import { decodeBase64 } from '@std/encoding';
import type { X509Certificate } from 'node:crypto';

const MAX_CLOCK_SKEW_SECONDS = 5 * 60;
const CACHE_TTL_MS = 60 * 60 * 1000;
const encoder = new TextEncoder();

/** The public key and its ID as provided by WeChat Pay. */
export type PlatformPublicKey = { id: string; pem: string };

export type DecryptedCertificate = {
  serial_no: string;
  effective_time?: string;
  expire_time?: string;
  certificate: string;
};

type CachedCertificate = {
  certificate: X509Certificate;
  validFrom: number;
  validTo: number;
};

function readSignature(headers: Headers) {
  const serial = headers.get('Wechatpay-Serial');
  const timestamp = headers.get('Wechatpay-Timestamp');
  const nonce = headers.get('Wechatpay-Nonce');
  const signature = headers.get('Wechatpay-Signature');
  const type = headers.get('Wechatpay-Signature-Type');
  if (
    !serial || !timestamp || !nonce || !signature ||
    (type !== null && type !== 'WECHATPAY2-SHA256-RSA2048') ||
    !/^\d+$/.test(timestamp) ||
    Math.abs(Math.floor(Date.now() / 1000) - Number(timestamp)) >
      MAX_CLOCK_SKEW_SECONDS ||
    !/^[A-Za-z0-9+/]+={0,2}$/.test(signature)
  ) throw new Error('Invalid WeChat Pay signature headers');
  return { serial, timestamp, nonce, signature };
}

type SignedResponse = { headers: Headers; body: Uint8Array };
type Signature = ReturnType<typeof readSignature>;

async function verify(
  details: Signature,
  body: Uint8Array,
  spki: Uint8Array,
): Promise<boolean> {
  const key = await crypto.subtle.importKey(
    'spki',
    new Uint8Array(spki),
    { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' },
    false,
    ['verify'],
  );
  const prefix = encoder.encode(`${details.timestamp}\n${details.nonce}\n`);
  const message = new Uint8Array(prefix.length + body.length + 1);
  message.set(prefix);
  message.set(body, prefix.length);
  message[message.length - 1] = 10;
  return await crypto.subtle.verify(
    'RSASSA-PKCS1-v1_5',
    key,
    new Uint8Array(decodeBase64(details.signature)),
    message,
  );
}

function isValid(certificate: CachedCertificate, timestamp: string) {
  const time = Number(timestamp) * 1000;
  return certificate.validFrom <= time && time < certificate.validTo;
}

function verifyCertificateSignature(
  certificate: CachedCertificate | undefined,
  signature: Signature,
  body: Uint8Array,
) {
  return certificate !== undefined &&
    isValid(certificate, signature.timestamp) &&
    verify(
      signature,
      body,
      certificate.certificate.publicKey.export({ format: 'der', type: 'spki' }),
    );
}

/** Verifies business replies and authenticates freshly downloaded certificates. */
export class ResponseVerifier {
  readonly #publicKey?: PlatformPublicKey;
  #certificates = new Map<string, CachedCertificate>();
  #refreshAt = 0;

  constructor(publicKey?: PlatformPublicKey) {
    this.#publicKey = publicKey;
  }

  async #verifyPublicKey(signature: Signature, body: Uint8Array) {
    if (this.#publicKey?.id !== signature.serial) return false;
    const pem = this.#publicKey.pem.replace(/-----[^-]+-----|\s+/g, '');
    return await verify(signature, body, decodeBase64(pem));
  }

  /** Cache certificates only after their transport signature and serials match. */
  async acceptCertificates(
    response: SignedResponse,
    decrypted: DecryptedCertificate[],
  ): Promise<void> {
    const signature = readSignature(response.headers);
    // X.509 parsing is needed only in certificate mode. Public key mode uses Web Crypto.
    const { X509Certificate } = await import('node:crypto');
    const next = new Map<string, CachedCertificate>();
    for (const item of decrypted) {
      const certificate = new X509Certificate(item.certificate);
      const serial = item.serial_no.toUpperCase();
      if (
        certificate.serialNumber.toUpperCase() !== serial || next.has(serial)
      ) {
        throw new Error('Invalid WeChat Pay certificate serial');
      }
      next.set(serial, {
        certificate,
        validFrom: Math.max(
          Date.parse(certificate.validFrom),
          item.effective_time ? Date.parse(item.effective_time) : -Infinity,
        ),
        validTo: Math.min(
          Date.parse(certificate.validTo),
          item.expire_time ? Date.parse(item.expire_time) : Infinity,
        ),
      });
    }

    const serial = signature.serial.toUpperCase();
    const signer = this.#certificates.get(serial) ?? next.get(serial);
    const verified = signature.serial.startsWith('PUB_KEY_ID_')
      ? await this.#verifyPublicKey(signature, response.body)
      : await verifyCertificateSignature(signer, signature, response.body);
    if (!verified) throw new Error('Invalid WeChat Pay certificate response');
    this.#certificates = next;
    this.#refreshAt = Date.now() + CACHE_TTL_MS;
  }

  /** Check the original body bytes using the WeChat Pay key named in the reply. */
  async verify(
    response: SignedResponse,
    refreshCertificates: () => Promise<unknown>,
  ): Promise<void> {
    const signature = readSignature(response.headers);
    if (signature.serial.startsWith('PUB_KEY_ID_')) {
      if (await this.#verifyPublicKey(signature, response.body)) return;
      throw new Error('Invalid WeChat Pay public key signature');
    }
    if (!/^[0-9a-f]+$/i.test(signature.serial)) {
      throw new Error('Invalid WeChat Pay certificate serial');
    }
    const serial = signature.serial.toUpperCase();
    let certificate = this.#certificates.get(serial);
    if (
      !certificate || !isValid(certificate, signature.timestamp) ||
      Date.now() >= this.#refreshAt
    ) {
      await refreshCertificates();
      certificate = this.#certificates.get(serial);
    }
    if (
      !await verifyCertificateSignature(certificate, signature, response.body)
    ) {
      throw new Error('Invalid WeChat Pay certificate signature');
    }
  }
}

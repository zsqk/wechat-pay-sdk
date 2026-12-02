import { decodeBase64, encodeHex } from '@std/encoding';

// 接受有限的时钟偏差, 缩短旧响应可被重新使用的时间窗口。
const MAX_CLOCK_SKEW_SECONDS = 5 * 60;
// 即使证书本身仍有效, 也定期刷新平台发布的启用与弃用信息。
const CACHE_TTL_MS = 60 * 60 * 1000;
const encoder = new TextEncoder();

/**
 * 从微信商户平台获取的验签公钥及其标识。
 * id 以 PUB_KEY_ID_ 开头, pem 是与此 ID 对应的公钥文本。
 */
export type PlatformPublicKey = { id: string; pem: string };

/** 从下载接口解密得到的证书及其平台元数据。 */
export type DecryptedCertificate = {
  serial_no: string;
  effective_time?: string;
  expire_time?: string;
  certificate: string;
};

/** 验签使用证书自身有效期和微信平台启用、弃用时间的交集。 */
type CachedCertificate = {
  spki: ArrayBuffer;
  validFrom: number;
  validTo: number;
};

/** 先校验签名所需的头部和时间戳, 避免用过期响应触发证书下载。 */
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

/** 必须保留收到的原始响应字节, 包括 JSON 的空格和换行。 */
type SignedResponse = { headers: Headers; body: Uint8Array };
type Signature = ReturnType<typeof readSignature>;

/** 公钥模式和证书模式都用 SPKI 公钥执行同一套 SHA256-RSA 验签。 */
async function verify(
  details: Signature,
  body: Uint8Array,
  spki: BufferSource,
): Promise<boolean> {
  const key = await crypto.subtle.importKey(
    'spki',
    spki,
    { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' },
    false,
    ['verify'],
  );
  // 待验签串依次为时间戳、随机串和原始响应体, 每一段以 LF 结尾。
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
      certificate.spki,
    );
}

/** Web Crypto 导入 SPKI 公钥, 平台证书的外层结构由 ASN.1 解析。 */
async function parsePlatformCertificates(decrypted: DecryptedCertificate[]) {
  const { AsnParser, AsnSerializer } = await import('@peculiar/asn1-schema');
  const { Certificate } = await import('@peculiar/asn1-x509');
  const certificates = new Map<string, CachedCertificate>();
  for (const item of decrypted) {
    const content =
      /^-----BEGIN CERTIFICATE-----([\s\S]+)-----END CERTIFICATE-----$/
        .exec(item.certificate.trim())?.[1];
    if (!content) throw new Error('Invalid WeChat Pay certificate PEM');
    const { tbsCertificate } = AsnParser.parse(
      decodeBase64(content.replaceAll(/\s/g, '')),
      Certificate,
    );
    const serialBytes = new Uint8Array(tbsCertificate.serialNumber);
    // DER 在最高位为 1 的正整数前补 00, 平台返回的序列号不含这个字节。
    const offset = serialBytes.length > 1 && serialBytes[0] === 0 ? 1 : 0;
    const serial = item.serial_no.toUpperCase();
    if (
      serialBytes.length === 0 || (serialBytes[0] & 0x80) !== 0 ||
      encodeHex(serialBytes.subarray(offset)).toUpperCase() !== serial ||
      certificates.has(serial)
    ) throw new Error('Invalid WeChat Pay certificate serial');

    // 平台可以在证书有效期内提前弃用该证书, 缓存采用更严格的时间窗口。
    certificates.set(serial, {
      spki: AsnSerializer.serialize(tbsCertificate.subjectPublicKeyInfo),
      validFrom: Math.max(
        tbsCertificate.validity.notBefore.getTime().getTime(),
        item.effective_time ? Date.parse(item.effective_time) : -Infinity,
      ),
      validTo: Math.min(
        tbsCertificate.validity.notAfter.getTime().getTime(),
        item.expire_time ? Date.parse(item.expire_time) : Infinity,
      ),
    });
  }
  return certificates;
}

/** 为单个 SDK 实例验证业务响应和证书下载响应, 并缓存通过验证的证书。 */
export class ResponseVerifier {
  readonly #publicKey?: PlatformPublicKey;
  #certificates = new Map<string, CachedCertificate>();
  #refreshAt = 0;

  constructor(publicKey?: PlatformPublicKey) {
    this.#publicKey = publicKey;
  }

  async #verifyPublicKey(signature: Signature, body: Uint8Array) {
    // 只使用本地信任且与响应标识一致的微信公钥。
    if (this.#publicKey?.id !== signature.serial) return false;
    const pem = this.#publicKey.pem.replace(/-----[^-]+-----|\s+/g, '');
    return await verify(signature, body, decodeBase64(pem));
  }

  /**
   * 验证证书下载响应, 成功后才替换缓存。
   * 候选证书已由调用方用 API V3 密钥解密, 这里继续核对证书身份和响应签名。
   */
  async acceptCertificates(
    response: SignedResponse,
    decrypted: DecryptedCertificate[],
  ): Promise<void> {
    const signature = readSignature(response.headers);
    // 1. 解析候选证书并核对序列号, 保留有效期和用于验签的 SPKI 公钥。
    const next = await parsePlatformCertificates(decrypted);

    // 2. 轮换时先用已信任的旧证书验签。首次下载时使用解密后匹配的候选证书。
    // 若签名标识是公钥 ID, 则使用调用方事先配置的微信公钥。
    const serial = signature.serial.toUpperCase();
    const signer = this.#certificates.get(serial) ?? next.get(serial);
    const verified = signature.serial.startsWith('PUB_KEY_ID_')
      ? await this.#verifyPublicKey(signature, response.body)
      : await verifyCertificateSignature(signer, signature, response.body);
    if (!verified) throw new Error('Invalid WeChat Pay certificate response');
    // 3. 验签成功后整体替换缓存, 下载异常时保留原有缓存内容。
    this.#certificates = next;
    this.#refreshAt = Date.now() + CACHE_TTL_MS;
  }

  /**
   * 按响应头声明的公钥 ID 或证书序列号选择验签密钥。
   * refreshCertificates 负责下载并交给 acceptCertificates 验证后更新缓存。
   */
  async verify(
    response: SignedResponse,
    refreshCertificates: () => Promise<unknown>,
  ): Promise<void> {
    const signature = readSignature(response.headers);
    if (signature.serial.startsWith('PUB_KEY_ID_')) {
      // 公钥 ID 必须与本地配置匹配, 公钥模式验签失败时不回退到证书模式。
      if (await this.#verifyPublicKey(signature, response.body)) return;
      throw new Error('Invalid WeChat Pay public key signature');
    }
    if (!/^[0-9a-f]+$/i.test(signature.serial)) {
      throw new Error('Invalid WeChat Pay certificate serial');
    }
    const serial = signature.serial.toUpperCase();
    let certificate = this.#certificates.get(serial);
    // 未见过的序列号可能来自平台证书轮换。过期或缓存到期时也重新下载。
    if (
      !certificate || !isValid(certificate, signature.timestamp) ||
      Date.now() >= this.#refreshAt
    ) {
      await refreshCertificates();
      certificate = this.#certificates.get(serial);
    }
    // 刷新后仍须匹配响应声明的证书, 并用该证书验证原始响应。
    if (
      !await verifyCertificateSignature(certificate, signature, response.body)
    ) {
      throw new Error('Invalid WeChat Pay certificate signature');
    }
  }
}

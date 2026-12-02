import { assertArray, assertUnknownObject } from '@zsqk/somefn/ts/object';
import { genAuth } from './common/gen-auth.ts';
import {
  type DecryptedCertificate,
  type PlatformPublicKey,
  ResponseVerifier,
} from './common/response-verifier.ts';
import {
  assertCertificate,
  decryptCertificate,
} from './components/get-certificates.ts';
import type {
  PrepayReqParams,
  PrepayRes,
} from './components/transactions-prepay.ts';
import type { PayDetailRes } from './components/transactions-get.ts';
import type {
  RefundReqParams,
  RefundRes,
} from './components/transactions-refund.ts';

export type { PlatformPublicKey } from './common/response-verifier.ts';

const DEFAULT_ENDPOINT = 'https://api.mch.weixin.qq.com';
const CERTIFICATES_PATH = '/v3/certificates';
const REFUNDS_PATH = '/v3/refund/domestic/refunds';
const DEFAULT_TIMEOUT_MS = 30_000;
const decoder = new TextDecoder();

export type WxpayRequestOptions = {
  /** 微信 API 定义的 HTTP 方法, 也会写入请求签名。 */
  method: 'GET' | 'POST';
  /** 以 / 开头的 API 路径和已编码的查询串, 直接参与签名。 */
  path: string;
  /** SDK 将其序列化为 JSON, 并使用同一份内容签名和发送。 */
  body?: unknown;
  /** 附加请求头。Authorization 等协议头由 SDK 设置。 */
  headers?: Record<string, string>;
};

export type WxpayConfig = {
  /** 发起支付或退款的微信支付商户号。 */
  mchid: string;
  /** 商户 API 证书序列号, 微信支付用它查找验证请求的商户公钥。 */
  rsaSN: string;
  /** 商户 API 证书对应的 Base64 私钥, 用于签署请求。 */
  keyString: string;
  /** 接口地址, 默认直连微信支付。开启验签时必须使用 HTTPS。 */
  endpoint?: string;
  /** 商户 API V3 密钥, 用于解密平台证书下载结果, 长度为 32 字节。 */
  apiV3KeyString?: string;
  /** 在公钥模式下可信的微信支付公钥及其 ID, 用于验证应答签名。 */
  platformPublicKey?: PlatformPublicKey;
  /**
   * 默认在提供 platformPublicKey 时开启响应验签。
   * 仅使用平台证书时, 需设为 true 并提供 apiV3KeyString。
   */
  verifyResponses?: boolean;
  /** 替换默认 fetch, 例如注入测试用的 HTTP 响应。 */
  fetcher?: typeof fetch;
  /** 开启后记录 HTTP 状态, 便于诊断请求。 */
  isDebug?: boolean;
};

/** 分别表示签名、网络或取消、响应校验、渠道 HTTP 错误。 */
type ErrorKind = 'signing' | 'transport' | 'response' | 'http';
type ResponseData = { response: Response; body: Uint8Array };

/** 仅提供调用方分流所需的错误类型、HTTP 状态与渠道错误码。 */
export class WxpayRequestError extends Error {
  override readonly name = 'WxpayRequestError';

  constructor(
    /** 请求失败的阶段, 用于区分配置错误、未知结果和渠道拒绝。 */
    readonly kind: ErrorKind,
    /** 已知的 HTTP 状态码, 请求未收到响应时可为空。 */
    readonly status?: number,
    /** 从渠道错误响应提取的结构化错误码。 */
    readonly code?: string,
  ) {
    super(`WeChat Pay request failed (${kind})`);
  }
}

function readJSON(text: string): unknown {
  return JSON.parse(text);
}

/** 兼容以文本返回的 JSON, 并将解析失败归为响应错误。 */
function readResult<T>(result: unknown): T {
  try {
    return (typeof result === 'string' ? readJSON(result) : result) as T;
  } catch {
    throw new WxpayRequestError('response');
  }
}

/** 提取形如 RESOURCE_NOT_EXISTS 的代码, 避免在错误中带出报文原文。 */
function readChannelCode(text: string): string | undefined {
  try {
    const data = readJSON(text);
    if (
      typeof data === 'object' && data !== null && 'code' in data &&
      typeof data.code === 'string' && /^[A-Z0-9_]{1,64}$/.test(data.code)
    ) return data.code;
  } catch {
    // 非 JSON 错误没有业务错误码, 调用方仍可按 HTTP 状态判断。
  }
}

/** 微信支付 API V3 客户端, 以商户为单位保存配置和平台证书缓存。 */
export class WxpaySDK {
  readonly mchid: string;
  readonly #signer: { mchid: string; rsaSN: string; keyString: string };
  readonly #endpoint: string;
  readonly #apiV3KeyString?: string;
  readonly #platformPublicKey?: PlatformPublicKey;
  readonly #verifier?: ResponseVerifier;
  readonly #fetch: typeof fetch;

  isDebug: boolean;

  constructor(config: WxpayConfig) {
    this.mchid = config.mchid.trim();
    this.#signer = {
      mchid: this.mchid,
      rsaSN: config.rsaSN.trim(),
      keyString: config.keyString,
    };
    this.#endpoint = (config.endpoint ?? DEFAULT_ENDPOINT).replace(/\/+$/, '');
    this.#apiV3KeyString = config.apiV3KeyString;
    this.#platformPublicKey = config.platformPublicKey;
    if (config.verifyResponses ?? config.platformPublicKey !== undefined) {
      const url = new URL(this.#endpoint);
      if (
        url.protocol !== 'https:' || url.username || url.password ||
        url.search || url.hash
      ) {
        throw new TypeError(
          'WeChat Pay verification requires an HTTPS endpoint',
        );
      }
      this.#verifier = new ResponseVerifier(config.platformPublicKey);
    }
    this.#fetch = config.fetcher ?? globalThis.fetch.bind(globalThis);
    this.isDebug = config.isDebug ?? false;
  }

  async #readResponse(
    { method, path, body, headers }: WxpayRequestOptions,
    signal?: AbortSignal,
  ): Promise<ResponseData> {
    // 1. 路径必须相对于配置的接口地址, 避免误签名或请求其他地址。
    if (!path.startsWith('/') || path.startsWith('//') || /[\\#]/.test(path)) {
      throw new WxpayRequestError('signing');
    }
    // 2. 请求体只序列化一次, 确保签名用的字节与实际发送的内容一致。
    const serialized = body === undefined ? undefined : JSON.stringify(body);
    let authorization: string;
    try {
      if (
        !this.mchid || !this.#signer.rsaSN || !this.#signer.keyString.trim()
      ) {
        throw new TypeError('Missing merchant signing configuration');
      }
      authorization = await genAuth(
        { method, path, body: serialized ?? '' },
        this.#signer,
      );
    } catch {
      throw new WxpayRequestError('signing');
    }

    // 3. 设置协议头。Authorization 标识商户证书, Wechatpay-Serial 指定应答使用的公钥 ID。
    const requestHeaders = new Headers(headers);
    requestHeaders.set('User-Agent', 'zsqk-z1 0.0.1');
    requestHeaders.set('Authorization', authorization);
    requestHeaders.set('Accept', 'application/json');
    requestHeaders.set('Accept-Language', 'zh-CN');
    if (serialized !== undefined) {
      requestHeaders.set('Content-Type', 'application/json');
    }
    if (this.#platformPublicKey) {
      requestHeaders.set('Wechatpay-Serial', this.#platformPublicKey.id);
    }

    try {
      // 4. 把取消信号交给 fetch, 并在验签模式下拒绝跟随重定向。
      signal?.throwIfAborted();
      const response = await this.#fetch(`${this.#endpoint}${path}`, {
        method,
        signal,
        redirect: this.#verifier ? 'error' : undefined,
        headers: requestHeaders,
        body: serialized,
      });
      // 5. 保留响应原始字节, 解析或重新序列化后会改变待验签内容。
      return { response, body: new Uint8Array(await response.arrayBuffer()) };
    } catch {
      throw new WxpayRequestError('transport');
    }
  }

  /** 使用调用方的取消信号。验签模式下无外部信号时设 30 秒截止时间。 */
  #requestSignal(signal?: AbortSignal): AbortSignal | undefined {
    return signal ??
      (this.#verifier ? AbortSignal.timeout(DEFAULT_TIMEOUT_MS) : undefined);
  }

  /**
   * 发送 API V3 请求。开启验签时, 验证成功后才把成功响应交给调用方。
   *
   * @param options HTTP 方法、协议路径、可选请求体和附加请求头
   * @param signal 调用方的取消信号, 同时用于该次请求触发的证书下载
   * @returns 解析后的 JSON, 或非 JSON 成功响应的正文
   * @throws {WxpayRequestError} 商户签名、网络、响应校验或渠道 HTTP 请求失败
   */
  async request(
    options: WxpayRequestOptions,
    signal?: AbortSignal,
  ): Promise<unknown> {
    const requestSignal = this.#requestSignal(signal);
    // 1. 证书下载需先解密候选证书才能完成首次验签, 使用专用流程避免递归。
    if (
      this.#verifier && options.method === 'GET' &&
      options.path === CERTIFICATES_PATH
    ) {
      return (await this.#loadCertificates(requestSignal)).data;
    }
    const { response, body } = await this.#readResponse(options, requestSignal);
    if (this.isDebug) console.log('WeChat Pay HTTP status', response.status);

    // 2. 成功响应必须验签。失败响应带有签名时也验证, 以拒绝无效签名。
    if (
      this.#verifier &&
      (response.ok || response.headers.has('Wechatpay-Signature'))
    ) {
      try {
        await this.#verifier.verify(
          { headers: response.headers, body },
          () => this.getCertificates(requestSignal),
        );
      } catch {
        throw new WxpayRequestError('response', response.status);
      }
    }

    // 3. 完成所需的验签后再解析正文, 并把 HTTP 失败与成功响应区分开。
    const text = decoder.decode(body);
    if (!response.ok) {
      // 微信可能返回未签名的 HTTP 错误。仅提取状态和 JSON 渠道错误码。
      const isChannelError = response.headers.has('Wechatpay-Signature') ||
        response.headers.get('Content-Type')?.includes('application/json');
      throw new WxpayRequestError(
        'http',
        response.status,
        isChannelError ? readChannelCode(text) : undefined,
      );
    }
    if (!response.headers.get('Content-Type')?.includes('application/json')) {
      return text;
    }
    try {
      return readJSON(text);
    } catch {
      throw new WxpayRequestError('response', response.status);
    }
  }

  /**
   * 创建 JSAPI 预支付单并返回调起支付所需的预支付 ID。
   * 实际支付结果以交易查询或已验证的支付通知为准。
   */
  async prepay(p: PrepayReqParams, signal?: AbortSignal): Promise<PrepayRes> {
    const res = await this.request({
      method: 'POST',
      path: '/v3/pay/transactions/jsapi',
      body: p,
    }, signal);
    return readResult<PrepayRes>(res);
  }

  /**
   * 按微信支付交易号查询原交易, 用于核对支付状态、商户和交易金额。
   * 调用方可据此确认待退款交易与本地收款记录对应。
   */
  async queryByID(
    transactionID: string,
    signal?: AbortSignal,
  ): Promise<PayDetailRes> {
    const query = new URLSearchParams({ mchid: this.mchid });
    const res = await this.request({
      method: 'GET',
      path: `/v3/pay/transactions/id/${
        encodeURIComponent(transactionID)
      }?${query}`,
    }, signal);
    return readResult<PayDetailRes>(res);
  }

  /** 已知本地商户订单号时, 用该订单号查询商户名下的原交易。 */
  async queryByOutTradeNo(
    outTradeNo: string,
    signal?: AbortSignal,
  ): Promise<PayDetailRes> {
    const query = new URLSearchParams({ mchid: this.mchid });
    const res = await this.request({
      method: 'GET',
      path: `/v3/pay/transactions/out-trade-no/${
        encodeURIComponent(outTradeNo)
      }?${query}`,
    }, signal);
    return readResult<PayDetailRes>(res);
  }

  /**
   * 向微信申请退款。接口受理后仍可能返回 PROCESSING, 须再查单确认结果。
   * 同一笔退款重试时沿用原 out_refund_no, 由渠道识别重复申请。
   */
  async refunds(p: RefundReqParams, signal?: AbortSignal): Promise<RefundRes> {
    const res = await this.request({
      method: 'POST',
      path: REFUNDS_PATH,
      body: p,
    }, signal);
    return readResult<RefundRes>(res);
  }

  /**
   * 按商户退款单号查询退款, 供定时续查、重试前核对或本地对账。
   * 调用方应核对返回的原交易、金额和入账方, 再推进本地订单或账务。
   */
  async queryRefund(
    outRefundNo: string,
    signal?: AbortSignal,
  ): Promise<RefundRes> {
    const res = await this.request({
      method: 'GET',
      path: `${REFUNDS_PATH}/${encodeURIComponent(outRefundNo)}`,
    }, signal);
    return readResult<RefundRes>(res);
  }

  /**
   * 使用商户 API V3 密钥下载和解密平台证书, 返回 PEM 及平台元数据。
   * 开启验签时, 下载响应通过验证后才更新当前 SDK 实例的证书缓存。
   */
  async getCertificates(signal?: AbortSignal): Promise<DecryptedCertificate[]> {
    return (await this.#loadCertificates(this.#requestSignal(signal)))
      .decrypted;
  }

  async #loadCertificates(signal?: AbortSignal) {
    // 1. 导入仅可解密的 AES-GCM 密钥, 用于打开平台加密的证书内容。
    const keyBytes = new TextEncoder().encode(this.#apiV3KeyString ?? '');
    if (keyBytes.length !== 32) throw new WxpayRequestError('signing');
    const key = await crypto.subtle.importKey(
      'raw',
      keyBytes,
      'AES-GCM',
      false,
      ['decrypt'],
    );
    // 2. 签名请求下载证书, 保留下载响应的原文和签名头。
    const { response, body } = await this.#readResponse(
      { method: 'GET', path: CERTIFICATES_PATH },
      signal,
    );
    if (!response.ok) {
      throw new WxpayRequestError(
        'http',
        response.status,
        readChannelCode(decoder.decode(body)),
      );
    }
    try {
      // 3. 校验外层结构和加密算法, 解密 PEM 并保留证书序列号与有效期。
      const data = readJSON(decoder.decode(body));
      assertUnknownObject(data);
      assertArray(data.data);
      const decrypted = await Promise.all(data.data.map(async (item) => {
        assertCertificate(item);
        const { encrypt_certificate, ...metadata } = item;
        if (encrypt_certificate.algorithm !== 'AEAD_AES_256_GCM') {
          throw new Error('Invalid WeChat Pay certificate encryption');
        }
        return {
          ...metadata,
          certificate: await decryptCertificate(key, encrypt_certificate),
        };
      }));
      // 4. 开启验签时先验证下载响应, 再由验签器更新证书缓存。
      await this.#verifier?.acceptCertificates({
        headers: response.headers,
        body,
      }, decrypted);
      return { data, decrypted };
    } catch {
      throw new WxpayRequestError('response', response.status);
    }
  }
}

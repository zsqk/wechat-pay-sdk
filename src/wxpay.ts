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
  method: 'GET' | 'POST';
  path: string;
  body?: unknown;
  headers?: Record<string, string>;
};

export type WxpayConfig = {
  mchid: string;
  rsaSN: string;
  keyString: string;
  endpoint?: string;
  apiV3KeyString?: string;
  platformPublicKey?: PlatformPublicKey;
  /** Enable response verification. Defaults to true if a platform public key is provided. */
  verifyResponses?: boolean;
  fetcher?: typeof fetch;
  isDebug?: boolean;
};

type ErrorKind = 'signing' | 'transport' | 'response' | 'http';
type ResponseData = { response: Response; body: Uint8Array };

/** A safe diagnostic without the provider response body or request credentials. */
export class WxpayRequestError extends Error {
  override readonly name = 'WxpayRequestError';

  constructor(
    readonly kind: ErrorKind,
    readonly status?: number,
    readonly code?: string,
  ) {
    super(`WeChat Pay request failed (${kind})`);
  }
}

function readJSON(text: string): unknown {
  return JSON.parse(text);
}

function readResult<T>(result: unknown): T {
  try {
    return (typeof result === 'string' ? readJSON(result) : result) as T;
  } catch {
    throw new WxpayRequestError('response');
  }
}

function readChannelCode(text: string): string | undefined {
  try {
    const data = readJSON(text);
    if (
      typeof data === 'object' && data !== null && 'code' in data &&
      typeof data.code === 'string' && /^[A-Z0-9_]{1,64}$/.test(data.code)
    ) return data.code;
  } catch {
    // A non-JSON failure still has an HTTP status.
  }
}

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
    if (!path.startsWith('/') || path.startsWith('//') || /[\\#]/.test(path)) {
      throw new WxpayRequestError('signing');
    }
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
      signal?.throwIfAborted();
      const response = await this.#fetch(`${this.#endpoint}${path}`, {
        method,
        signal,
        redirect: this.#verifier ? 'error' : undefined,
        headers: requestHeaders,
        body: serialized,
      });
      return { response, body: new Uint8Array(await response.arrayBuffer()) };
    } catch {
      throw new WxpayRequestError('transport');
    }
  }

  #requestSignal(signal?: AbortSignal): AbortSignal | undefined {
    return signal ??
      (this.#verifier ? AbortSignal.timeout(DEFAULT_TIMEOUT_MS) : undefined);
  }

  /** Send an API v3 request. Verification mode authenticates raw response bytes. */
  async request(
    options: WxpayRequestOptions,
    signal?: AbortSignal,
  ): Promise<unknown> {
    const requestSignal = this.#requestSignal(signal);
    if (
      this.#verifier && options.method === 'GET' &&
      options.path === CERTIFICATES_PATH
    ) {
      return (await this.#loadCertificates(requestSignal)).data;
    }
    const { response, body } = await this.#readResponse(options, requestSignal);
    if (this.isDebug) console.log('WeChat Pay HTTP status', response.status);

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

    const text = decoder.decode(body);
    if (!response.ok) {
      // WeChat's API examples treat unsigned HTTP errors separately from success.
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

  /** Start JSAPI payment. */
  async prepay(p: PrepayReqParams, signal?: AbortSignal): Promise<PrepayRes> {
    const res = await this.request({
      method: 'POST',
      path: '/v3/pay/transactions/jsapi',
      body: p,
    }, signal);
    return readResult<PrepayRes>(res);
  }

  /** Query an original transaction by its WeChat Pay transaction ID. */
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

  /** Query an original transaction by its merchant order number. */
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

  /** Submit a refund with its merchant refund number. */
  async refunds(p: RefundReqParams, signal?: AbortSignal): Promise<RefundRes> {
    const res = await this.request({
      method: 'POST',
      path: REFUNDS_PATH,
      body: p,
    }, signal);
    return readResult<RefundRes>(res);
  }

  /** Query a refund by its merchant refund number. */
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

  /** Download and decrypt platform certificates using the merchant API v3 key. */
  async getCertificates(signal?: AbortSignal): Promise<DecryptedCertificate[]> {
    return (await this.#loadCertificates(this.#requestSignal(signal)))
      .decrypted;
  }

  async #loadCertificates(signal?: AbortSignal) {
    const keyBytes = new TextEncoder().encode(this.#apiV3KeyString ?? '');
    if (keyBytes.length !== 32) throw new WxpayRequestError('signing');
    const key = await crypto.subtle.importKey(
      'raw',
      keyBytes,
      'AES-GCM',
      false,
      ['decrypt'],
    );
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

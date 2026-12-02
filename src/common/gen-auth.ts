import { rsaSign } from '@zsqk/somefn/js/hash';
import { encodeBase64 } from '@std/encoding';

/**
 * 用商户 API 证书对应的私钥签名, 让微信支付校验请求来源和内容。
 * 私钥使用 Base64 内容, 允许包含折行。商户号和证书序列号标识验签公钥。
 *
 * @param opt 实际发送的方法、请求路径和序列化后的原始请求体
 * @returns 可直接写入 Authorization 请求头的完整值
 */
export async function genAuth(
  opt: {
    method: string;
    path: string;
    body: string;
  },
  { keyString, mchid, rsaSN }: {
    keyString: string;
    mchid: string;
    rsaSN: string;
  },
): Promise<string> {
  // 1. 每次请求生成随机串和 Unix 秒级时间戳, 并将它们纳入签名。
  const nonceStr = crypto.randomUUID().replaceAll('-', '');
  const timestamp = Date.now().toString().slice(0, -3);
  const text = genText({ ...opt, nonceStr, timestamp });

  // 2. 去掉私钥 Base64 的排版空白, 使用 SHA256-RSA 计算签名。
  const sign = await rsaSign({
    hash: 'SHA-256',
    s: keyString.replaceAll(/\s/g, ''),
  }, text);

  // 3. 附上商户号和商户证书序列号, 让微信支付选对商户公钥。
  return `WECHATPAY2-SHA256-RSA2048 mchid="${mchid}",`
    .concat(`nonce_str="${nonceStr}",signature="${encodeBase64(sign)}",`)
    .concat(`timestamp="${timestamp}",`)
    .concat(`serial_no="${rsaSN}"`);
}

/**
 * 按微信支付 V3 的字段顺序和 LF 换行格式构造待签名串。
 * path 包含编码后的查询串, body 为空时仍须保留最后一个 LF。
 *
 * @see https://pay.wechatpay.cn/doc/v3/merchant/4012365342
 */
function genText({
  method,
  path,
  timestamp,
  nonceStr,
  body,
}: {
  method: string;
  path: string;
  timestamp: string;
  nonceStr: string;
  body: string;
}) {
  return `${method}
${path}
${timestamp}
${nonceStr}
${body}
`;
}

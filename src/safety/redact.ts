/**
 * Streaming secret redactor for tool outputs, session logs, and terminal streams.
 * Preserves AWS Account IDs, ARNs, bucket names, and diagnostic identifiers while
 * stripping credentials, signatures, tokens, and private keys.
 */
const SECRET_PATTERNS: Array<[RegExp, string]> = [
  // PEM private key blocks
  [
    /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g,
    '[REDACTED_PRIVATE_KEY]',
  ],
  // Multi-token Authorization / Proxy-Authorization headers (Basic, Bearer, AWS4-HMAC-SHA256, SharedKey)
  [
    /\b((?:Proxy-)?Authorization\s*:\s*)(?:AWS4-HMAC-SHA256[^\r\n]+|SharedKey\s+[^\s,\r\n]+|Bearer\s+[^\s,\r\n]+|Basic\s+[A-Za-z0-9+/=]+)/gi,
    '$1[REDACTED_AUTH]',
  ],
  // Standalone Bearer tokens (JWTs / API keys)
  [/\b(Bearer\s+)[A-Za-z0-9._~+/=-]{16,}/gi, '$1[REDACTED_TOKEN]'],
  // Known provider API keys (Anthropic, OpenAI, GitHub, Google, Slack)
  [
    /\b(sk-ant-[A-Za-z0-9_-]{16,}|sk-[A-Za-z0-9_-]{20,}|gh[pousr]_[A-Za-z0-9]{20,}|AIza[0-9A-Za-z_-]{35})\b/g,
    '[REDACTED_API_KEY]',
  ],
  // AWS Secret Access Key / Session Token assignments
  [
    /((?:aws_secret_access_key|secretAccessKey|secret_access_key|aws_session_token|sessionToken|session_token|x-amz-security-token)\s*[:=]\s*["']?)[^\s"',}\r\n]{12,}/gi,
    '$1[REDACTED_SECRET]',
  ],
  // CSV / pair with AKIA/ASIA access key followed by 40-char secret
  [/\b((?:AKIA|ASIA)[0-9A-Z]{16}\s*[,:=]\s*)([A-Za-z0-9/+=]{40})\b/g, '$1[REDACTED_AWS_SECRET]'],
  // Presigned URL signatures & Azure SAS sig
  [
    /([?&](?:X-Amz-Signature|X-Goog-Signature|X-Amz-Security-Token|sig)=)[^&\s"']+/gi,
    '$1[REDACTED_SIG]',
  ],
  // JSON / env secret fields
  [
    /("(?:apiKey|api_key|clientSecret|client_secret|accessToken|access_token|refreshToken|refresh_token|sasToken|sas_token|signingSecret|password|private_key)"\s*:\s*")[^"]+(")/gi,
    '$1[REDACTED]$2',
  ],
  // Azure Storage connection string AccountKey
  [/(AccountKey=)[^;\s"']+/gi, '$1[REDACTED_KEY]'],
]

export function redactSecrets(input: string): string {
  if (!input) return input
  let out = input
  for (const [re, replacement] of SECRET_PATTERNS) {
    out = out.replace(re, replacement)
  }
  return out
}

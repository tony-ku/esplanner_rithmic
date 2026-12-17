import { ProviderException } from '../provider.js';

export function isRpSuccess(rpCode: unknown): boolean {
  return Array.isArray(rpCode) && rpCode.length === 1 && String(rpCode[0]) === '0';
}

export function rpCodeArray(rpCode: unknown): string[] {
  if (!Array.isArray(rpCode)) return [];
  return rpCode.map((item) => String(item));
}

export function rpFailure(rpCode: unknown, context: string, retryable = false): ProviderException {
  const codes = rpCodeArray(rpCode);
  const code = codes[0] ?? 'UNKNOWN';
  const text = codes.length > 1 ? codes.slice(1).join(' ').trim() : '';
  const message = text ? `${context}: [${code}] ${text}` : `${context}: Rithmic returned code ${code}`;
  return new ProviderException(code, message, retryable);
}

export function assertRpSuccess(rpCode: unknown, context: string): void {
  if (!isRpSuccess(rpCode)) throw rpFailure(rpCode, context);
}

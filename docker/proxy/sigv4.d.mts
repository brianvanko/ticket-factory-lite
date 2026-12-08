export interface AwsSigningCredentials {
  accessKeyId: string;
  secretAccessKey: string;
  sessionToken?: string;
}
export interface SignInput {
  method: string;
  host: string;
  path: string;
  headers?: Record<string, string>;
  body?: Buffer | string;
  region: string;
  service: string;
  now?: Date;
  credentials: AwsSigningCredentials;
}
export interface Signed {
  headers: Record<string, string>;
  signature: string;
  canonicalRequest: string;
  stringToSign: string;
  signedHeaders: string;
}
export function uriEncode(text: string): string;
export function canonicalUri(path: string): string;
export function canonicalQuery(path: string): string;
export function signRequest(input: SignInput): Signed;

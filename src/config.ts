import { z } from 'zod';
import { parseCorsOriginAllowlist } from './http/public-policy.js';

export interface PublicApiConfig {
  corsOrigins: ReadonlySet<string>;
  rateLimitMax: number;
  rateLimitWindowMs: number;
  trustProxy: boolean;
}

const portSchema = z.coerce.number().int().min(1).max(65_535);
const integerFromEnvironment = (name: string, fallback: number, min: number, max: number) =>
  z.coerce.number().int().min(min).max(max).default(fallback);

export const DEFAULT_MEDIA_PREFIX = 'koharu/media';
export const DEFAULT_PHOTO_MAX_BYTES = 10 * 1024 * 1024;
export const DEFAULT_FILE_MAX_BYTES = 20 * 1024 * 1024;

export function resolvePort(value = process.env.PORT): number {
  return portSchema.parse(value ?? 3000);
}

export function resolveDatabasePath(environment: NodeJS.ProcessEnv = process.env): string {
  const value = environment.DATABASE_PATH?.trim();
  return value && value.length > 0 ? value : './data/koharu.sqlite';
}

function parseCanonicalOrigin(value: string, name: string): string {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error(`${name} must be a valid HTTP(S) origin`);
  }
  const isLocalHttp =
    url.protocol === 'http:' && (url.hostname === 'localhost' || url.hostname === '127.0.0.1');
  if (url.protocol !== 'https:' && !isLocalHttp) {
    throw new Error(`${name} must use HTTPS, except for localhost development`);
  }
  if (
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    (url.pathname !== '/' && url.pathname !== '')
  ) {
    throw new Error(`${name} must be a canonical origin without credentials or a path`);
  }
  return url.origin;
}

export function resolvePublicOrigin(environment: NodeJS.ProcessEnv = process.env): string {
  const value = environment.PUBLIC_ORIGIN?.trim();
  if (!value) {
    throw new Error('PUBLIC_ORIGIN is required (for example https://api.example.com)');
  }
  return parseCanonicalOrigin(value, 'PUBLIC_ORIGIN');
}

export function resolvePublicApiConfig(
  environment: NodeJS.ProcessEnv = process.env,
): PublicApiConfig {
  const max = integerFromEnvironment('PUBLIC_RATE_LIMIT_MAX', 120, 1, 10_000).parse(
    environment.PUBLIC_RATE_LIMIT_MAX,
  );
  const windowSeconds = integerFromEnvironment(
    'PUBLIC_RATE_LIMIT_WINDOW_SECONDS',
    60,
    1,
    3_600,
  ).parse(environment.PUBLIC_RATE_LIMIT_WINDOW_SECONDS);
  return {
    corsOrigins: parseCorsOriginAllowlist(environment.PUBLIC_CORS_ORIGINS),
    rateLimitMax: max,
    rateLimitWindowMs: windowSeconds * 1_000,
    trustProxy: environment.TRUST_PROXY === 'true',
  };
}

export interface TelegramConfig {
  botToken: string;
}

export function resolveTelegramConfig(
  environment: NodeJS.ProcessEnv = process.env,
): TelegramConfig {
  const botToken = environment.TELEGRAM_BOT_TOKEN?.trim();
  if (!botToken) {
    throw new Error('TELEGRAM_BOT_TOKEN is required');
  }
  return { botToken };
}

export interface S3Config {
  accessKeyId: string;
  bucket: string;
  endpoint: string;
  forcePathStyle: boolean;
  prefix: string;
  region: string;
  secretAccessKey: string;
}

export interface MediaConfig {
  enabled: boolean;
  publicBaseUrl: string | null;
  s3: S3Config | null;
}

function hasValue(value: string | undefined): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function parseS3Endpoint(value: string, allowInsecure: boolean): string {
  let endpoint: URL;
  try {
    endpoint = new URL(value);
  } catch {
    throw new Error('S3_ENDPOINT must be a valid HTTP or HTTPS origin');
  }
  if (endpoint.protocol !== 'https:' && endpoint.protocol !== 'http:') {
    throw new Error('S3_ENDPOINT must use HTTP or HTTPS');
  }
  if (
    endpoint.username ||
    endpoint.password ||
    endpoint.search ||
    endpoint.hash ||
    (endpoint.pathname !== '/' && endpoint.pathname !== '')
  ) {
    throw new Error('S3_ENDPOINT must be a canonical origin without credentials or a path');
  }
  if (endpoint.protocol === 'http:' && !allowInsecure) {
    throw new Error('HTTP S3_ENDPOINT requires S3_ALLOW_INSECURE=true');
  }
  return endpoint.origin;
}

function parseS3Prefix(value: string): string {
  const prefix = value.replace(/^\/+|\/+$/gu, '');
  const segments = prefix.split('/');
  if (
    !prefix ||
    prefix.length > 512 ||
    segments.some(
      (segment) =>
        !segment ||
        segment === '.' ||
        segment === '..' ||
        !/^[A-Za-z0-9!_.*'()-]+$/u.test(segment),
    )
  ) {
    throw new Error('S3_PREFIX must be a safe relative object-key prefix');
  }
  return prefix;
}

function parsePublicBaseUrl(value: string): string {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error('MEDIA_PUBLIC_BASE_URL must be a valid HTTP(S) URL');
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    throw new Error('MEDIA_PUBLIC_BASE_URL must use HTTP or HTTPS');
  }
  if (url.username || url.password || url.search || url.hash) {
    throw new Error('MEDIA_PUBLIC_BASE_URL must not contain credentials, query or hash');
  }
  return url.toString().replace(/\/+$/u, '');
}

export function resolveMediaConfig(environment: NodeJS.ProcessEnv = process.env): MediaConfig {
  const publicBaseRaw = environment.MEDIA_PUBLIC_BASE_URL?.trim();
  const publicBaseUrl = publicBaseRaw ? parsePublicBaseUrl(publicBaseRaw) : null;

  const endpoint = environment.S3_ENDPOINT?.trim();
  const bucket = environment.S3_BUCKET?.trim();
  const accessKeyId = environment.S3_KEY?.trim();
  const secretAccessKey = environment.S3_SECRET?.trim();

  const core = [
    ['S3_ENDPOINT', endpoint],
    ['S3_BUCKET', bucket],
    ['S3_KEY', accessKeyId],
    ['S3_SECRET', secretAccessKey],
  ] as const;
  const configured = core.filter(([, value]) => hasValue(value));
  if (configured.length === 0) {
    return { enabled: false, publicBaseUrl, s3: null };
  }
  if (configured.length !== core.length) {
    const missing = core
      .filter(([, value]) => !hasValue(value))
      .map(([name]) => name)
      .join(', ');
    throw new Error(`S3 media storage configuration is incomplete; missing ${missing}`);
  }

  const allowInsecure = environment.S3_ALLOW_INSECURE === 'true';
  const normalizedBucket = bucket as string;
  if (
    normalizedBucket.length > 255 ||
    normalizedBucket.includes('/') ||
    normalizedBucket.includes('\\')
  ) {
    throw new Error('S3_BUCKET must be a bucket name without path separators');
  }
  const prefixRaw = environment.S3_PREFIX?.trim();
  return {
    enabled: true,
    publicBaseUrl,
    s3: {
      accessKeyId: accessKeyId as string,
      bucket: normalizedBucket,
      endpoint: parseS3Endpoint(endpoint as string, allowInsecure),
      forcePathStyle: environment.S3_FORCE_PATH_STYLE !== 'false',
      prefix: parseS3Prefix(prefixRaw && prefixRaw.length > 0 ? prefixRaw : DEFAULT_MEDIA_PREFIX),
      region: environment.S3_REGION?.trim() || 'us-east-1',
      secretAccessKey: secretAccessKey as string,
    },
  };
}

export interface ServerConfig {
  databasePath: string;
  media: MediaConfig;
  port: number;
  publicApi: PublicApiConfig;
  publicOrigin: string;
  telegram: TelegramConfig;
  workerEnabled: boolean;
}

export function resolveServerConfig(environment: NodeJS.ProcessEnv = process.env): ServerConfig {
  return {
    databasePath: resolveDatabasePath(environment),
    media: resolveMediaConfig(environment),
    port: resolvePort(environment.PORT),
    publicApi: resolvePublicApiConfig(environment),
    publicOrigin: resolvePublicOrigin(environment),
    telegram: resolveTelegramConfig(environment),
    workerEnabled: environment.KOHARU_WORKER_ENABLED !== 'false',
  };
}

export function parseTelegramChannelId(value: string): bigint {
  const trimmed = value.trim();
  if (!/^-\d+$/u.test(trimmed)) {
    throw new Error('Telegram channel ID must be a negative integer (for example -1001234567890)');
  }
  return BigInt(trimmed);
}

import { registerAs } from '@nestjs/config';

export default registerAs('aws', () => {
  const accountId =
    process.env.R2_ACCOUNT_ID || process.env.CLOUDFLARE_ACCOUNT_ID || '';
  const r2Endpoint =
    process.env.R2_ENDPOINT ||
    process.env.CLOUDFLARE_R2_ENDPOINT ||
    process.env.AWS_S3_ENDPOINT ||
    (accountId ? `https://${accountId}.r2.cloudflarestorage.com` : '');

  return {
    accessKeyId: process.env.R2_ACCESS_KEY_ID || process.env.AWS_ACCESS_KEY_ID,
    secretAccessKey:
      process.env.R2_SECRET_ACCESS_KEY || process.env.AWS_SECRET_ACCESS_KEY,
    region:
      process.env.R2_REGION ||
      (r2Endpoint ? 'auto' : process.env.AWS_REGION || 'auto'),
    s3Bucket:
      process.env.R2_BUCKET ||
      process.env.R2_BUCKET_NAME ||
      process.env.AWS_S3_BUCKET ||
      process.env.AWS_S3_BUCKET_NAME,
    s3Endpoint: r2Endpoint,
    r2AccountId: accountId,
    r2PublicUrl: (
      process.env.R2_PUBLIC_URL ||
      process.env.CLOUDFLARE_R2_PUBLIC_URL ||
      ''
    ).replace(/\/+$/, ''),
    signedUrlExpiresSeconds:
      Number(process.env.R2_SIGNED_URL_EXPIRES_SECONDS) || 3600,
  };
});

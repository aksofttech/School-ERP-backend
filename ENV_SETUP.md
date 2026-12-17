# Environment Setup

## Database Configuration

Create a `.env` file in the `backend` directory with the following content:

```env
# Database Configuration
DATABASE_URL="postgresql://postgres:5899@localhost:5437/edu_erp?schema=public"
DB_HOST=localhost
DB_PORT=5437
DB_USERNAME=postgres
DB_PASSWORD=5899
DB_NAME=edu_erp

# Application Configuration
PORT=3000
NODE_ENV=development

# JWT Configuration
JWT_SECRET=your-super-secret-jwt-key-change-this-in-production
JWT_EXPIRES_IN=1h
JWT_REFRESH_SECRET=your-super-secret-refresh-key-change-this-in-production
JWT_REFRESH_EXPIRES_IN=15d
SALT_ROUNDS=10
DATA_ENCRYPTION_KEY=your-32-byte-aes256-encryption-secret
ENFORCE_HTTPS=true

# Monitoring & Logging
LOG_LEVEL=info
SLOW_QUERY_THRESHOLD_MS=1000
SENTRY_DSN=
DATABASE_READ_URL=

# Redis Configuration (Optional - recommended in production for cache, rate limiting & Bull queues)
REDIS_URL=
REDIS_HOST=localhost
REDIS_PORT=6379
REDIS_PASSWORD=
REDIS_DB=0
REDIS_TTL=600
DISABLE_REDIS=false

# Email Dispatch & Cron Configuration (Optional)
SMTP_HOST=
SMTP_PORT=587
SMTP_USER=
SMTP_PASS=
EMAIL_FROM=noreply@school-erp.local
RESEND_API_KEY=
CRON_TIMEZONE=Asia/Kolkata
DEFAULT_MONTHLY_FEE_AMOUNT=2500

# Cloudflare R2 Storage Configuration (PDFs, Images, Admit Cards & ID Cards)
R2_ACCOUNT_ID=
R2_ENDPOINT=
R2_ACCESS_KEY_ID=
R2_SECRET_ACCESS_KEY=
R2_BUCKET=
R2_REGION=auto
R2_PUBLIC_URL=
R2_SIGNED_URL_EXPIRES_SECONDS=3600

# AWS S3 Configuration (Optional fallback if not using R2_* keys)
AWS_ACCESS_KEY_ID=
AWS_SECRET_ACCESS_KEY=
AWS_REGION=us-east-1
AWS_S3_BUCKET=
```

## Setup Steps

1. **Create the `.env` file** in the `backend` directory with the content above.

2. **Install dependencies:**
   ```bash
   npm install
   ```

3. **Generate Prisma Client:**
   ```bash
   npm run prisma:generate
   ```

4. **Run database migrations** (after creating your Prisma schema):
   ```bash
   npm run prisma:migrate
   ```

5. **Start the development server:**
   ```bash
   npm run start:dev
   ```

## Database Connection Details

- **Host:** localhost
- **Port:** 5437
- **Database:** edu_erp
- **Username:** postgres
- **Password:** 5899

**Note:** If your PostgreSQL username is different from `postgres`, update the `DATABASE_URL` and `DB_USERNAME` in the `.env` file accordingly.


// backend/app.ts
import 'dotenv/config';
import express from 'express';
import cors from 'cors';
import helmet from 'helmet';
import serverless from 'serverless-http';

// Import routes
import authRoutes from './src/routes/auth.routes.js';
import productsRoutes from './src/routes/products.routes.js';
import ordersRoutes from './src/routes/orders.routes.js';
import cartRoutes from './src/routes/cart.routes.js';
import quotesRoutes from './src/routes/quotes.routes.js';
import errorHandler from './src/middleware/errorHandler.js';
import userRoutes from './src/routes/user.routes.js';
import sitemapRoutes from './src/routes/sitemap.routes.js';
import whatsappRoutes, { webhookRouter as whatsappWebhookRoutes } from './src/routes/whatsapp.routes.js';
import telegramWebhookRoutes from './src/routes/telegram.routes.js';
import { adsFeedRouter, leadsRouter, trackRouter } from './src/routes/leads.routes.js';
import { alertsRouter, toolsRouter } from './src/routes/tools.routes.js';
import { WORKER_EVENT_SOURCE } from './src/services/whatsapp.service.js';
import { runWorker } from './src/services/whatsapp.worker.js';
import { CATALOG_SYNC_EVENT_SOURCE, runCatalogSync } from './src/services/catalog.sync.js';
import { PRICE_SYNC_EVENT_SOURCE, runPriceSync } from './src/services/price.sync.js';
import pricingRoutes from './src/routes/pricing.routes.js';
import crmRoutes from './src/routes/crm.routes.js';
import { FESTIVAL_REBUILD_EVENT_SOURCE, festivalStatus } from './src/services/festival.js';
import { requestSiteRebuild } from './src/services/site.rebuild.js';
import { MAINTENANCE_EVENT_SOURCE, runLeadMaintenance } from './src/services/leads.service.js';
import { ALERTS_EVENT_SOURCE, runProductAlerts } from './src/services/product-alerts.service.js';
import { SEARCH_CONSOLE_EVENT_SOURCE, runSearchConsoleSync } from './src/services/search-console.service.js';
import {
    LEAD_SCORING_EVENT_SOURCE, REORDER_DIGEST_EVENT_SOURCE, runLeadScoring, runReorderDigest,
} from './src/services/lead-intel.service.js';
import { notifyAdmin } from './src/services/telegram.service.js';

const app = express();

// Lambda sets this automatically; it is never present locally or in a container.
const IS_LAMBDA = Boolean(process.env.AWS_LAMBDA_FUNCTION_NAME);

// ============================================
// 1. SECURITY MIDDLEWARE
// ============================================

// Allow Google Login Popups and Cross-Origin Images
app.use(helmet({
    crossOriginOpenerPolicy: { policy: "same-origin-allow-popups" },
    crossOriginResourcePolicy: { policy: "cross-origin" }
}));

// Origins come from the environment so that a deploy target change is a config
// change, not a code change. FRONTEND_URLS is a comma-separated list.
const configuredOrigins = (process.env.FRONTEND_URLS || process.env.FRONTEND_URL || '')
    .split(',')
    .map(o => o.trim())
    .filter(Boolean);

const allowedOrigins = [
    'http://localhost:5173',
    'http://localhost:8080',
    'http://localhost:3000',
    ...configuredOrigins
];

// Optional, off by default: Vercel preview deployments get a unique URL per
// branch/PR (e.g. protodesign-git-feature-x-team.vercel.app), so an exact list
// cannot cover them. Rather than wildcard-allowing all of *.vercel.app --
// which is shared hosting, so that would trust every app anyone else deploys
// there too -- this accepts one project-scoped regex opted into explicitly.
const previewOriginPattern = process.env.FRONTEND_ORIGIN_PATTERN
    ? new RegExp(process.env.FRONTEND_ORIGIN_PATTERN)
    : null;

app.use(cors({
    origin: (origin, callback) => {
        // Allow requests with no origin (like mobile apps or curl requests)
        if (!origin) return callback(null, true);

        if (allowedOrigins.includes(origin) ||
            (previewOriginPattern && previewOriginPattern.test(origin)) ||
            process.env.NODE_ENV === 'development' && (
                origin.startsWith('http://192.168.') ||
                origin.startsWith('http://10.') ||
                origin.startsWith('http://localhost')
            )
        ) {
            return callback(null, true);
        }

        console.warn(JSON.stringify({ event: 'cors_blocked', origin }));
        callback(new Error('Not allowed by CORS'));
    },
    credentials: true,
    methods: ['GET', 'POST', 'PUT', 'DELETE', 'OPTIONS', 'PATCH'],
    allowedHeaders: ['Content-Type', 'Authorization', 'X-Requested-With']
}));

// ============================================
// 2. BODY PARSING
// ============================================
// NOTE: Lambda caps the synchronous invoke payload at 6MB. Large files must go
// browser -> S3/Cloudinary directly via presigned upload, never through here.
// `verify` keeps the exact bytes: webhook signatures (Meta's
// X-Hub-Signature-256) are computed over the raw body, not the parsed JSON.
app.use(express.json({ limit: '5mb', verify: (req, res, buf) => { (req as any).rawBody = buf; } }));
app.use(express.urlencoded({ extended: true, limit: '5mb' }));

// Under Lambda the parsers above never run. serverless-http builds a request
// with no socket, already marked complete; body-parser 2 (Express 5) reads that
// as "body already consumed" and skips it, leaving req.body as the raw Buffer
// serverless-http attached -- so every JSON field arrived undefined (login,
// Google sign-in, cart, checkout). Parse that Buffer here instead. Multipart
// bodies are left alone: multer reads the stream itself.
app.use((req, res, next) => {
    if (!Buffer.isBuffer(req.body)) return next();
    const type = req.headers['content-type'] || '';
    (req as any).rawBody = req.body;
    const text = req.body.toString('utf8');
    if (type.includes('application/json')) {
        try {
            req.body = text ? JSON.parse(text) : {};
        } catch {
            return next(Object.assign(new Error('Malformed JSON body'), { status: 400 }));
        }
    } else if (type.includes('application/x-www-form-urlencoded')) {
        req.body = Object.fromEntries(new URLSearchParams(text));
    }
    next();
});

// ============================================
// 3. REQUEST LOGGING
// ============================================
app.use((req, res, next) => {
    console.log(JSON.stringify({ event: 'request', method: req.method, path: req.path }));
    next();
});

// ============================================
// 4. API ROUTES
// ============================================
app.use('/', sitemapRoutes);

app.get('/api/health', (req, res) => {
    res.json({
        status: 'OK',
        timestamp: new Date().toISOString(),
        environment: process.env.NODE_ENV,
        runtime: IS_LAMBDA ? 'lambda' : 'server'
    });
});

// Sale schedule for the storefront banner. Changes only at a sale boundary.
app.get('/api/festival', (req, res) => {
    res.set('Cache-Control', 'public, max-age=60');
    res.json(festivalStatus());
});

app.use('/api/auth', authRoutes);
app.use('/api/products', productsRoutes);
app.use('/api/pricing', pricingRoutes);
app.use('/api/orders', ordersRoutes);
app.use('/api/cart', cartRoutes);
app.use('/api/quotes', quotesRoutes);
app.use('/api/user', userRoutes);
app.use('/api/whatsapp', whatsappRoutes);
app.use('/api/track', trackRouter);
app.use('/api/leads', leadsRouter);
app.use('/api/crm', crmRoutes);
app.use('/api/ads', adsFeedRouter);
app.use('/api/tools', toolsRouter);
app.use('/api/alerts', alertsRouter);
app.use('/api/webhooks/whatsapp', whatsappWebhookRoutes);
app.use('/api/webhooks/telegram', telegramWebhookRoutes);

// ============================================
// 5. ERROR HANDLING
// ============================================
app.use((req, res) => {
    res.status(404).json({ error: 'Route not found', path: req.path });
});

app.use(errorHandler);

// ============================================
// 6. ENTRYPOINTS
// ============================================

// Lambda entrypoint. serverless-http translates the Function URL event into the
// req/res pair Express expects, so routing above is unchanged.
//
// The other event shapes are the WhatsApp worker's own async self-invoke
// (see dispatch.kick) and the scheduled jobs from EventBridge. All can
// only arrive through lambda:InvokeFunction, which requires IAM; a Function URL
// request is always wrapped in an HTTP event, so it can never be mistaken for
// any of them.
const httpHandler = serverless(app);
export const handler = async (event: any, context: any) => {
    if (event?.source === WORKER_EVENT_SOURCE) {
        return runWorker({ remainingMs: () => context.getRemainingTimeInMillis() });
    }
    if (event?.source === CATALOG_SYNC_EVENT_SOURCE) {
        return runCatalogSync({ remainingMs: () => context.getRemainingTimeInMillis() });
    }
    // On PriceSyncCadence (infra/template.yaml): read every trusted-seller listing and reprice printers (price.sync.js).
    if (event?.source === PRICE_SYNC_EVENT_SOURCE) {
        return runPriceSync({ remainingMs: () => context.getRemainingTimeInMillis() });
    }
    // A sale starting or ending changes every printer's price; prerendered pages
    // must follow or Merchant Center sees them disagree with the feed.
    if (event?.source === FESTIVAL_REBUILD_EVENT_SOURCE) {
        return requestSiteRebuild('festival_boundary');
    }
    // Daily: prune visit tracking and alert before Neon's storage cap.
    if (event?.source === MAINTENANCE_EVENT_SOURCE) {
        return runLeadMaintenance({ alert: notifyAdmin });
    }
    // Hourly: email back-in-stock and price-drop alerts that have come true.
    if (event?.source === ALERTS_EVENT_SOURCE) {
        return runProductAlerts({ remainingMs: () => context.getRemainingTimeInMillis() });
    }
    // Daily: copy Search Console's newest final day(s) for the Search demand section.
    if (event?.source === SEARCH_CONSOLE_EVENT_SOURCE) {
        return runSearchConsoleSync({ remainingMs: () => context.getRemainingTimeInMillis(), alert: notifyAdmin });
    }
    // Hourly: rescore open leads and alert the ones that just turned hot.
    if (event?.source === LEAD_SCORING_EVENT_SOURCE) {
        return runLeadScoring({ alert: notifyAdmin, remainingMs: () => context.getRemainingTimeInMillis() });
    }
    // Mondays: who is likely to need filament this week.
    if (event?.source === REORDER_DIGEST_EVENT_SOURCE) {
        return runReorderDigest({ alert: notifyAdmin });
    }
    return httpHandler(event, context);
};

// Local / container entrypoint. Skipped under Lambda, where listening on a port
// would do nothing.
if (!IS_LAMBDA) {
    const PORT = Number(process.env.PORT || process.env.API_PORT || 3001);
    const HOST = '0.0.0.0';

    const server = app.listen(PORT, HOST, () => {
        console.log(`✅ Server running on http://${HOST}:${PORT}`);
    });

    process.on('SIGTERM', () => {
        console.log('SIGTERM received. Closing server...');
        server.close(() => process.exit(0));
    });
}

export default app;

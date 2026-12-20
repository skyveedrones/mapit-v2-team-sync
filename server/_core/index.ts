import express, { Request, Response, NextFunction } from "express";
import { createServer } from "http";
import net from "net";
import { createExpressMiddleware } from "@trpc/server/adapters/express";
import { appRouter } from "../routers";
import { createContext } from "./context";
import { serveStatic, setupVite } from "./vite";
import { tusRouter } from "../tusUploadRoute";
import photoUploadRouter from "../photoUploadRoute";
import { imageProxyRouter } from "../imageProxy";
import { handleStripeWebhook } from "../stripe-webhook";
import clerkWebhookRouter from "../routes/clerk-webhook";
import { initializeVersion, getVersionJson } from "../version";
import { initializeRedisClient, createPerUserRateLimiter, createUploadRateLimiter, createConcurrentRequestsLimiter, closeRedisClient } from "./rateLimiter";
import { ENV } from "./env";
import * as db from "../db";
import emailRouter from "../routes/email";
import overlayUploadRouter from "../routes/overlay-upload";
import documentUploadRouter from "../routes/document-upload";
import pdfConverterRouter from "../routes/pdf-converter";
import createOverlayRouter from "../routes/create-overlay";
import { registerStorageProxy } from "./storageProxy";
import { ensureR2Cors } from "../storage";
import cors from "cors";

// Force rebuild trigger - CORS fix deployed

function isPortAvailable(port: number): Promise<boolean> {
  return new Promise(resolve => {
    const server = net.createServer();
    server.listen(port, () => {
      server.close(() => resolve(true));
    });
    server.on("error", () => resolve(false));
  });
}

async function findAvailablePort(startPort: number = 3000): Promise<number> {
  for (let port = startPort; port < startPort + 20; port++) {
    if (await isPortAvailable(port)) {
      return port;
    }
  }
  throw new Error(`No available port found starting from ${startPort}`);
}

async function startServer() {
  const DEFAULT_PORT = 3000;
  const app = express();
  const server = createServer(app);

  // --- CORS MUST be the VERY FIRST middleware ---
  const corsOptions: cors.CorsOptions = {
    origin: (origin, callback) => {
      // Allow requests with no origin (mobile apps, curl, server-to-server)
      if (!origin) return callback(null, true);
      const allowedExact = [
        'https://mapit.skyveedrones.com',
        'http://localhost:3000',
        'http://localhost:5173',
        'http://localhost:4173',
      ];
      if (
        allowedExact.includes(origin) ||
        origin.endsWith('.mapit-skyveedrones.pages.dev') ||
        origin.endsWith('.manus.computer')
      ) {
        return callback(null, true);
      }
      console.warn(`[CORS] Blocked origin: ${origin}`);
      return callback(new Error(`CORS: origin ${origin} not allowed`));
    },
    credentials: true,
    methods: ['GET', 'POST', 'PUT', 'DELETE', 'OPTIONS', 'PATCH', 'HEAD'],
    allowedHeaders: ['Content-Type', 'Authorization', 'Accept', 'X-Requested-With', 'Cache-Control'],
    exposedHeaders: ['Content-Length', 'X-JSON-Response'],
    maxAge: 86400,
  };

  // Explicit OPTIONS preflight handler — MUST be first
  app.options('*', cors(corsOptions));
  // Apply CORS to all routes
  app.use(cors(corsOptions));

  // Trust proxy for accurate rate limiting behind reverse proxy
  app.set('trust proxy', 1);
  
  // CORS logging middleware
  app.use((req: Request, res: Response, next: NextFunction) => {
    console.log(`[CORS] ${req.method} ${req.path} from ${req.get('origin')}`);
    next();
  });
  
  // Initialize version system
  initializeVersion();

  // Stripe webhook endpoint - must be registered BEFORE express.json() for raw body
  app.post("/api/stripe/webhook", express.raw({ type: 'application/json' }), handleStripeWebhook);

  // Clerk webhook endpoint - must be registered BEFORE express.json() for raw body verification
  app.use("/api", clerkWebhookRouter);

  // Overlay upload route — uses multer for multipart parsing (registered before express.json for safety)
  app.use("/api", overlayUploadRouter);
  
  // Document upload route — uploads file bytes to S3 and saves DB record
  app.use("/api", documentUploadRouter);
  
  // PDF to PNG converter route — uses multer for multipart parsing
  app.use("/api", pdfConverterRouter);
  
  // Configure body parser with larger size limit for file uploads (1.5GB for base64 encoded 1GB files)
  app.use(express.json({ limit: "1500mb" }));
  app.use(express.urlencoded({ limit: "1500mb", extended: true }));
  
  // Storage proxy — serves /manus-storage/{key} via signed Forge URLs
  registerStorageProxy(app);

  // Create overlay route — auto-add converted overlays to projects (AFTER express.json)
  app.use("/api", createOverlayRouter);
  
  // Custom error handler for payload too large errors - return JSON instead of HTML
  app.use((err: any, req: Request, res: Response, next: NextFunction) => {
    if (err.type === 'entity.too.large') {
      return res.status(413).json({
        error: {
          message: 'File too large. Maximum file size is 1GB.',
          code: 'PAYLOAD_TOO_LARGE'
        }
      });
    }
    next(err);
  });
  
  // Extract user from Clerk session token for rate limiting tier detection
  app.use('/api/trpc', async (req: Request, _res: Response, next: NextFunction) => {
    try {
      const authHeader = req.headers.authorization;
      if (authHeader && authHeader.startsWith('Bearer ')) {
        const { createClerkClient } = await import('@clerk/backend');
        const clerkClient = createClerkClient({ secretKey: ENV.clerkSecretKey });
        const requestState = await clerkClient.authenticateRequest(req as any, { authorizedParties: [] });
        if (requestState.isSignedIn) {
          const clerkUserId = requestState.toAuth().userId;
          if (clerkUserId) {
            const user = await db.getUserByClerkId(clerkUserId);
            if (user) (req as any).user = user;
          }
        }
      }
    } catch {
      // Not authenticated — will fall back to free tier limits
    }
    next();
  });

  // Apply rate limiting middleware to tRPC routes
  app.use('/api/trpc', createPerUserRateLimiter());
  app.use('/api/trpc', createConcurrentRequestsLimiter());
  
  // TUS video upload routes (before body parser to handle raw streams)
  app.use("/api", tusRouter);
  app.use("/api/upload", createUploadRateLimiter());
  
  // Direct-to-S3 photo upload routes
  app.use("/api", photoUploadRouter);
  
  // Image proxy routes for bypassing CloudFront 403 errors
  app.use("/api", imageProxyRouter);
  
  // Email/lead capture routes
  app.use("/api", emailRouter);

  // Version endpoint - returns current deployed version
  app.get("/api/version", (req, res) => {
    res.json(getVersionJson());
  });

  // PDF generation endpoint
  app.post("/api/generate-pdf", async (req, res) => {
    try {
      const { html, filename } = req.body;
      
      if (!html) {
        return res.status(400).json({ error: 'HTML content is required' });
      }
      
      // Set socket timeout to 120 seconds for map rendering
      req.socket.setTimeout(120000);
      
      const { generatePdfFromHtml } = await import('../pdfGenerator');
      const pdfBuffer = await generatePdfFromHtml(html);
      
      // Ensure pdfBuffer is a Buffer
      const buffer = Buffer.isBuffer(pdfBuffer) ? pdfBuffer : Buffer.from(pdfBuffer);
      
      // Set proper headers for PDF download
      res.setHeader('Content-Type', 'application/pdf');
      res.setHeader('Content-Length', buffer.length);
      res.setHeader('Content-Disposition', `attachment; filename="${filename || 'report.pdf'}"`);
      res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
      res.setHeader('Pragma', 'no-cache');
      res.setHeader('Expires', '0');
      
      // Send buffer as binary data
      res.end(buffer, 'binary');
      console.log('[PDF] PDF sent successfully, size:', buffer.length, 'bytes');
    } catch (error: any) {
      console.error('[PDF Generation Error]:', error?.message || error);
      if (!res.headersSent) {
        res.status(500).json({ error: 'Failed to generate PDF. Please try again.' });
      }
    }
  });
  
  // tRPC API
  app.use(
    "/api/trpc",
    createExpressMiddleware({
      router: appRouter,
      createContext,
      onError: ({ error, path }) => {
        console.error(`[tRPC Error] ${path}:`, error.message);
      },
    })
  );
  
  // development mode uses Vite, production mode uses static files
  if (process.env.NODE_ENV === "development") {
    await setupVite(app, server);
  } else {
    serveStatic(app);
  }

  // Honor the platform-provided port in every environment. Railway injects
  // PORT for its service, while the managed deployment health probe uses 3000.
  // Development still scans from that preferred port when it is already busy.
  const requestedPort = parseInt(process.env.PORT || "3000", 10) || 3000;
  const port = process.env.NODE_ENV === 'production'
    ? requestedPort
    : await findAvailablePort(requestedPort);
  console.log(`[Server] Using port ${port} (NODE_ENV=${process.env.NODE_ENV})`);

  // Set global request timeout to 120 seconds for PDF generation
  server.setTimeout(120000);
  
  server.listen(port, '0.0.0.0', () => {
    console.log(`[Server] Running on http://0.0.0.0:${port}/`);
  });

  // Apply R2 CORS policy at startup so browsers can PUT directly to R2
  ensureR2Cors().catch((err) => console.error('[R2] CORS bootstrap error:', err));

  const { startVideoWorker } = await import('../videoWorker');
  const stopVideoWorker = startVideoWorker();

  // Graceful shutdown
  process.on('SIGTERM', async () => {
    console.log('[Server] SIGTERM received, closing connections...');
    const deadline = setTimeout(() => process.exit(0), 10_000);
    deadline.unref();
    await stopVideoWorker();
    server.close(() => {
      console.log('[Server] Server closed');
      process.exit(0);
    });
  });
  
  // Global error handlers
  process.on('uncaughtException', (error) => {
    console.error('[Server] Uncaught Exception:', error);
  });
  
  process.on('unhandledRejection', (reason, promise) => {
    console.error('[Server] Unhandled Rejection at:', promise, 'reason:', reason);
  });
}

startServer().catch((error) => {
  console.error('[Server] Fatal startup error:', error);
  process.exit(1);
});

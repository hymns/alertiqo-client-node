import https from 'https';
import http from 'http';
import os from 'os';

export interface AlertiqoConfig {
  apiKey: string;
  endpoint: string;
  environment?: string;
  release?: string;
  tags?: Record<string, string>;
  beforeSend?: (error: ErrorReport) => ErrorReport | null;
  captureUnhandled?: boolean;
}

export interface ErrorReport {
  message: string;
  stack?: string;
  level: 'error' | 'warning' | 'info' | 'debug' | 'critical';
  timestamp: number;
  environment: string;
  release?: string;
  tags: Record<string, string>;
  context: {
    runtime?: string;
    nodeVersion?: string;
    platform?: string;
    arch?: string;
    hostname?: string;
    memoryUsage?: NodeJS.MemoryUsage;
  };
  breadcrumbs: Breadcrumb[];
}

export interface Breadcrumb {
  timestamp: number;
  message: string;
  category: string;
  level: 'error' | 'warning' | 'info' | 'debug';
  data?: Record<string, any>;
}

class Alertiqo {
  private config: AlertiqoConfig;
  private breadcrumbs: Breadcrumb[] = [];
  private initialized = false;

  constructor(config: AlertiqoConfig) {
    this.config = {
      environment: process.env.NODE_ENV || 'production',
      captureUnhandled: true,
      tags: {},
      ...config,
    };
  }

  init(): void {
    if (this.initialized) return;

    if (this.config.captureUnhandled) {
      process.on('uncaughtException', (error: Error) => {
        this.captureException(error);
        console.error('[Alertiqo] Uncaught Exception:', error);
      });

      process.on('unhandledRejection', (reason: any) => {
        const error = reason instanceof Error ? reason : new Error(String(reason));
        this.captureException(error);
        console.error('[Alertiqo] Unhandled Rejection:', reason);
      });
    }

    this.initialized = true;
  }

  captureException(error: Error | string, additionalData?: Record<string, any>): void {
    const errorObj = typeof error === 'string' ? new Error(error) : error;

    const report: ErrorReport = {
      message: errorObj.message,
      stack: errorObj.stack,
      level: 'error',
      timestamp: Date.now(),
      environment: this.config.environment || 'production',
      release: this.config.release,
      tags: { ...this.config.tags, ...additionalData?.tags },
      context: this.getContext(),
      breadcrumbs: [...this.breadcrumbs],
    };

    if (this.config.beforeSend) {
      const processedReport = this.config.beforeSend(report);
      if (!processedReport) return;
      this.sendReport(processedReport);
    } else {
      this.sendReport(report);
    }
  }

  captureMessage(message: string, level: ErrorReport['level'] = 'info'): void {
    const report: ErrorReport = {
      message,
      level,
      timestamp: Date.now(),
      environment: this.config.environment || 'production',
      release: this.config.release,
      tags: this.config.tags || {},
      context: this.getContext(),
      breadcrumbs: [...this.breadcrumbs],
    };

    this.sendReport(report);
  }

  addBreadcrumb(breadcrumb: Omit<Breadcrumb, 'timestamp'>): void {
    this.breadcrumbs.push({
      ...breadcrumb,
      timestamp: Date.now(),
    });

    if (this.breadcrumbs.length > 100) {
      this.breadcrumbs.shift();
    }
  }

  setUser(user: { id?: string; email?: string; username?: string }): void {
    this.config.tags = {
      ...this.config.tags,
      userId: user?.id || '',
      userEmail: user?.email || '',
    };
  }

  setTag(key: string, value: string): void {
    if (!this.config.tags) {
      this.config.tags = {};
    }
    this.config.tags[key] = value;
  }

  setTags(tags: Record<string, string>): void {
    this.config.tags = { ...this.config.tags, ...tags };
  }

  private getContext(): ErrorReport['context'] {
    return {
      runtime: 'node',
      nodeVersion: process.version,
      platform: os.platform(),
      arch: os.arch(),
      hostname: os.hostname(),
      memoryUsage: process.memoryUsage(),
    };
  }

  private sendReport(report: ErrorReport): void {
    const url = new URL(`${this.config.endpoint}/api/errors`);
    const isHttps = url.protocol === 'https:';
    const transport = isHttps ? https : http;

    const postData = JSON.stringify(report);

    const options = {
      hostname: url.hostname,
      port: url.port || (isHttps ? 443 : 80),
      path: url.pathname,
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(postData),
        'X-API-Key': this.config.apiKey,
      },
    };

    const req = transport.request(options, (res) => {
      if (res.statusCode && res.statusCode >= 400) {
        console.error(`[Alertiqo] Failed to send error report: ${res.statusCode}`);
      }
    });

    req.on('error', (error) => {
      console.error('[Alertiqo] Failed to send error report:', error.message);
    });

    req.write(postData);
    req.end();
  }
}

// Express middleware
export function alertiqoMiddleware(alertiqo: Alertiqo) {
  return (err: Error, req: any, res: any, next: any) => {
    alertiqo.addBreadcrumb({
      message: `${req.method} ${req.path}`,
      category: 'http',
      level: 'info',
      data: {
        method: req.method,
        url: req.originalUrl,
        query: req.query,
        ip: req.ip,
      },
    });

    alertiqo.captureException(err, {
      tags: {
        route: req.path,
        method: req.method,
      },
    });

    next(err);
  };
}

export default Alertiqo;

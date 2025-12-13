import https from 'https';
import http from 'http';
import os from 'os';
import fs from 'fs';
import path from 'path';

export interface AlertiqoConfig {
  apiKey: string;
  endpoint: string;
  environment?: string;
  release?: string;
  tags?: Record<string, string>;
  beforeSend?: (error: ErrorReport) => ErrorReport | null;
  captureUnhandled?: boolean;
}

export interface CodeContext {
  pre_lines: string[];
  error_line: string;
  post_lines: string[];
  start_line: number;
}

export interface ErrorReport {
  message: string;
  stack?: string;
  file?: string;
  line?: number;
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
  code_context?: CodeContext;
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
    const { file, line } = this.parseStackTrace(errorObj.stack);
    const codeContext = this.getCodeContext(file, line);

    const report: ErrorReport = {
      message: errorObj.message,
      stack: errorObj.stack,
      file,
      line,
      level: 'error',
      timestamp: Date.now(),
      environment: this.config.environment || 'production',
      release: this.config.release,
      tags: { ...this.config.tags, ...additionalData?.tags },
      context: this.getContext(),
      breadcrumbs: [...this.breadcrumbs],
      code_context: codeContext,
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

  private parseStackTrace(stack?: string): { file?: string; line?: number } {
    if (!stack) return {};
    
    // Parse first line of stack trace: "at Function (file:line:col)"
    const lines = stack.split('\n');
    for (const line of lines) {
      // Match patterns like:
      // at Object.<anonymous> (/path/to/file.js:10:5)
      // at /path/to/file.js:10:5
      const match = line.match(/\((.+):(\d+):\d+\)/) || line.match(/at (.+):(\d+):\d+/);
      if (match) {
        const filePath = match[1];
        // Skip node_modules and internal files
        if (!filePath.includes('node_modules') && !filePath.startsWith('internal/')) {
          return {
            file: filePath,
            line: parseInt(match[2], 10),
          };
        }
      }
    }
    return {};
  }

  private getCodeContext(file?: string, line?: number, contextLines = 5): CodeContext | undefined {
    if (!file || !line) return undefined;
    
    try {
      // Only read local files
      if (!fs.existsSync(file)) return undefined;
      
      const content = fs.readFileSync(file, 'utf-8');
      const lines = content.split('\n');
      
      const startLine = Math.max(1, line - contextLines);
      const endLine = Math.min(lines.length, line + contextLines);
      
      const preLines: string[] = [];
      const postLines: string[] = [];
      let errorLine = '';
      
      for (let i = startLine; i <= endLine; i++) {
        const codeLine = lines[i - 1] || '';
        if (i < line) {
          preLines.push(codeLine);
        } else if (i === line) {
          errorLine = codeLine;
        } else {
          postLines.push(codeLine);
        }
      }
      
      return {
        pre_lines: preLines,
        error_line: errorLine,
        post_lines: postLines,
        start_line: startLine,
      };
    } catch {
      return undefined;
    }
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

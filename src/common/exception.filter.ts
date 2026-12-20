import { ArgumentsHost, Catch, ExceptionFilter, HttpException, Logger } from '@nestjs/common';
import { ApiError } from './errors';

interface JsonResponse {
  status(code: number): JsonResponse;
  json(body: unknown): void;
  headersSent?: boolean;
}

function clientStatus(err: unknown): number | null {
  if (err instanceof HttpException) return err.getStatus();
  // body-parser errors (malformed JSON, too large) carry an http status
  const status = (err as { status?: unknown; statusCode?: unknown })?.status ?? (err as { statusCode?: unknown })?.statusCode;
  return typeof status === 'number' && status >= 400 && status < 500 ? status : null;
}

@Catch()
export class AllExceptionsFilter implements ExceptionFilter {
  private readonly logger = new Logger('Http');

  catch(err: unknown, host: ArgumentsHost): void {
    const res = host.switchToHttp().getResponse<JsonResponse>();
    if (res.headersSent) return;

    if (err instanceof ApiError) {
      const error: Record<string, unknown> = { code: err.code, message: err.message };
      if (err.details) error.details = err.details;
      res.status(err.httpStatus).json({ error });
      return;
    }

    const status = clientStatus(err);
    if (status === 404) {
      res.status(404).json({ error: { code: 'NOT_FOUND', message: 'not found' } });
      return;
    }
    if (status !== null) {
      const e = err as { type?: unknown; cause?: { type?: unknown } };
      const parseFailed = e.type === 'entity.parse.failed' || e.cause?.type === 'entity.parse.failed';
      const message = parseFailed ? 'malformed JSON body' : 'bad request';
      res.status(status).json({ error: { code: 'VALIDATION_FAILED', message } });
      return;
    }

    this.logger.error(err instanceof Error ? (err.stack ?? err.message) : String(err));
    res.status(500).json({ error: { code: 'INTERNAL_ERROR', message: 'internal error' } });
  }
}

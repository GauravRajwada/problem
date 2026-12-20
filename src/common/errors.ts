export interface ErrorDetail {
  field: string;
  issue: string;
}

export class ApiError extends Error {
  constructor(
    public readonly httpStatus: number,
    public readonly code: string,
    message: string,
    public readonly details?: ErrorDetail[],
  ) {
    super(message);
  }

  static validation(message: string, details?: ErrorDetail[]): ApiError {
    return new ApiError(400, 'VALIDATION_FAILED', message, details);
  }

  static notFound(message = 'not found'): ApiError {
    return new ApiError(404, 'NOT_FOUND', message);
  }
}

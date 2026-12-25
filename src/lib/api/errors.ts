export type FieldError = { field: string; code: string };

export class ApiError extends Error {
  constructor(
    public status: number,
    public code: string,
    message: string,
    public retryAfter?: number,
    public headers?: Record<string, string>,
  ) {
    super(message);
  }
  fields?: FieldError[];
}

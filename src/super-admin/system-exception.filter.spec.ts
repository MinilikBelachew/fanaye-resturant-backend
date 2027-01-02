import { ArgumentsHost } from '@nestjs/common';
import { SystemExceptionFilter } from './system-exception.filter';

describe('SystemExceptionFilter', () => {
  it('should preserve plain error object messages instead of Unknown unhandled exception', () => {
    const reply = jest.fn();
    const recordError = jest.fn().mockResolvedValue(undefined);
    const filter = new SystemExceptionFilter(
      { httpAdapter: { reply } } as never,
      { recordError } as never,
    );

    const host = {
      switchToHttp: () => ({
        getRequest: () => ({
          method: 'POST',
          originalUrl: '/backend/v1/files/upload',
          user: { id: 'u1', tenantId: 't1', branchId: 'b1' },
          headers: {},
        }),
        getResponse: () => ({}),
      }),
    } as unknown as ArgumentsHost;

    filter.catch(
      { message: 'File size too large. Got 15MB.', http_code: 400 },
      host,
    );

    expect(recordError).toHaveBeenCalledWith(
      expect.objectContaining({
        statusCode: 500,
        path: '/backend/v1/files/upload',
        message: 'File size too large. Got 15MB.',
      }),
    );
    expect(reply).toHaveBeenCalled();
  });
});

import type { Request } from 'express';

/** Request ID để nối log của mọi dòng thuộc cùng một HTTP request. */
export interface RequestContext {
  requestId: string;
}

export interface RequestWithContext extends Request {
  requestContext?: RequestContext;
  route: { path?: string };
}

import { NetworkInterceptorPipeline } from "./pipeline";

// No interceptors are registered right now. The anonymous-register workaround
// that used to live here is gone: the 400 it papered over was caused by
// `encodeAnonymousId` emitting standard instead of URL-safe Base64, and that is
// fixed at the source. The pipeline stays as the extension point for future
// request/response hooks.
export const networkInterceptorPipeline = new NetworkInterceptorPipeline();

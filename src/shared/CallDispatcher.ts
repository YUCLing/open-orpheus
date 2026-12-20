export type HandlerFunction<
  Args extends unknown[] = unknown[],
  Return extends unknown[] | void = void,
> = (...args: Args) => Return | Promise<Return>;

export type Callback = ((...args: unknown[]) => void) & {
  /** Explicitly finish the stream early; later callback invocations are ignored. */
  done(): void;
};

export type CallbackHandlerFunction<Args extends unknown[] = unknown[]> = (
  callback: Callback,
  ...args: Args
) => void | Promise<void>;

export interface CallbackLifetimeTracker {
  /**
   * Observe when `target` becomes unreachable. `onReleased` must not retain
   * `target`; the returned function stops observing.
   */
  track(target: object, onReleased: () => void): () => void;
}

class FinalizationRegistryTracker implements CallbackLifetimeTracker {
  private readonly registry = new FinalizationRegistry<() => void>((onReleased) => onReleased());

  track(target: object, onReleased: () => void): () => void {
    const token = {};
    this.registry.register(target, onReleased, token);
    return () => {
      this.registry.unregister(token);
    };
  }
}

function createReleasedCallback(stream: CallbackStream): () => void {
  return () => {
    stream.complete();
  };
}

function createForwardCallback(stream: CallbackStream): Callback {
  return Object.assign(
    (...args: unknown[]) => {
      stream.push(...args);
    },
    {
      done: () => {
        stream.complete();
      },
    }
  );
}

function createStreamErrorHandler(stream: CallbackStream): (error: unknown) => void {
  return (error: unknown) => {
    stream.fail(error);
  };
}

function observeHandlerResult(stream: CallbackStream, result: unknown): void {
  if (result === null || result === undefined) return;
  if (typeof (result as PromiseLike<unknown>).then !== "function") return;
  Promise.resolve(result).catch(createStreamErrorHandler(stream));
}

class CallbackStream {
  private closed = false;
  private unregister: (() => void) | undefined;
  private resolve!: () => void;
  private reject!: (error: unknown) => void;
  readonly promise: Promise<void>;

  constructor(private readonly sink: (...args: unknown[]) => void) {
    this.promise = new Promise<void>((resolve, reject) => {
      this.resolve = resolve;
      this.reject = reject;
    });
  }

  track(tracker: CallbackLifetimeTracker, target: object): void {
    this.unregister = tracker.track(target, createReleasedCallback(this));
  }

  push(...args: unknown[]): void {
    if (this.closed) return;
    this.sink.call(undefined, ...args);
  }

  complete(): void {
    if (!this.close()) return;
    this.resolve();
  }

  fail(error: unknown): void {
    if (!this.close()) return;
    this.reject(error);
  }

  private close(): boolean {
    if (this.closed) return false;
    this.closed = true;
    this.unregister?.();
    return true;
  }
}
export default class CallDispatcher {
  private handlers: Record<string, HandlerFunction> = Object.create(null);
  private callbackHandlers: Record<string, CallbackHandlerFunction> = Object.create(null);

  constructor(
    private readonly lifetimeTracker: CallbackLifetimeTracker = new FinalizationRegistryTracker()
  ) {}

  registerHandler<Args extends unknown[], Return extends unknown[] | void>(
    cmd: string,
    handler: HandlerFunction<Args, Return>
  ) {
    this.handlers[cmd] = handler as unknown as HandlerFunction;
  }

  registerHandlers(handlers: { [cmd: string]: HandlerFunction }) {
    for (const [cmd, handler] of Object.entries(handlers)) {
      this.registerHandler(cmd, handler);
    }
  }

  registerCallbackHandler<Args extends unknown[]>(
    cmd: string,
    handler: CallbackHandlerFunction<Args>
  ) {
    this.callbackHandlers[cmd] = handler as CallbackHandlerFunction;
  }

  hasCallbackHandler(cmd: string): boolean {
    return Boolean(this.callbackHandlers[cmd]);
  }

  dispatch(
    cmd: string,
    callback: (...args: unknown[]) => void,
    ...args: unknown[]
  ): Promise<void | false> {
    const callbackHandler = this.callbackHandlers[cmd];
    if (callbackHandler) {
      return this.dispatchCallbackHandler(callbackHandler, callback, args);
    }
    const handler = this.handlers[cmd];
    if (!handler) {
      return Promise.resolve(false);
    }
    let result: ReturnType<HandlerFunction>;
    try {
      result = handler(...args);
    } catch (error) {
      return Promise.reject(error);
    }
    return Promise.resolve(result).then((value) => {
      callback.call(undefined, ...(Array.isArray(value) ? value : []));
    });
  }

  private dispatchCallbackHandler(
    handler: CallbackHandlerFunction,
    callback: (...args: unknown[]) => void,
    args: unknown[]
  ): Promise<void> {
    const stream = new CallbackStream(callback);
    const forward = createForwardCallback(stream);
    stream.track(this.lifetimeTracker, forward);
    try {
      const result = handler(forward, ...args);
      observeHandlerResult(stream, result);
    } catch (error) {
      stream.fail(error);
    }
    return stream.promise;
  }
}
